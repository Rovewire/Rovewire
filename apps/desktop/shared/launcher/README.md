# Desktop launcher

The shell resolves the bundle beside its executable and starts the bundled
Node runtime with the absolute entry point in `service/main.mjs`. Both runtime
executables, the service entry point and the Flutter window under `app/` and the resources directory
must exist. The working directory is the user data root. The service owns
user settings, installations and connections. Any launcher-specific state
belongs under the user data root in launcher/config-NAME.json and has
schema_version 1.

## Service bootstrap on Windows

The service receives four pairs of arguments.

| Option | Value |
| --- | --- |
| --program-root | Absolute read-only bundle directory |
| --user-data-root | Absolute writable user directory |
| --desktop-pipe | Local named pipe for this launch |
| --auth-fd | 0, a private inherited input pipe |

Read fd 0 to EOF once before starting descendants. Its 64 ASCII lowercase
hex characters encode 32 random bytes without a newline. Never log the
credential or pass it to descendants. Connect from the launched Node
process itself. The launcher checks the client PID and permits one hello
attempt. Windows uses a separate per-user wake pipe with no payload.

## desktop_ipc_v2

Each frame is a four-byte unsigned big-endian **byte count** followed by
one UTF-8 JSON object of 1 through 1,048,576 bytes. Do not send delimiters.
The service sends hello first. Wait for hello_ack before making requests.
The following exchange shows the JSON bodies in wire order. Replace the
placeholder with the inherited credential.

~~~json
{"type":"hello","protocol":"desktop_ipc_v2","token":"<credential>"}
{"type":"hello_ack","protocol":"desktop_ipc_v2","capabilities":["service.ready","service.shutdown","discovery.scan","picker.installation","picker.workspace","picker.adapter","adapter.install","adapter.verify"]}
{"type":"request","id":"1","method":"service.ready","params":{"instance":"<uuid>","revision":3}}
{"type":"result","id":"1","result":{"instance":"<uuid>","revision":3,"endpoint":"<pipe-id>","ticket":"<window-ticket>"}}
{"type":"request","id":"3","method":"discovery.scan"}
{"type":"result","id":"3","result":[]}
{"type":"request","id":"4","method":"service.shutdown","params":{}}
{"type":"result","id":"4","result":{}}
~~~

IDs are nonempty strings of at most 128 UTF-8 bytes, unique for the
connection. Each request has one terminal result or error. The codec also
supports launcher progress and service cancellation for pending requests.

~~~json
{"type":"progress","id":"5","progress":{"received":16384,"total":330283}}
{"type":"cancel","id":"5"}
{"type":"error","id":"5","code":"cancelled"}
~~~

Cancellation is advisory. A late cancellation racing a terminal result is ignored. P1 operations complete synchronously. Reusing
an ID, sending malformed data or failing
authentication closes the connection and ends the owned process tree.

The service supplies its instance ID in `service.ready`. The launcher
returns the same instance and two distinct random values for the window.
The service connects to six launcher-owned data pipes. Each starts with
the window ticket. Lane zero carries events. The other lanes carry one
request each and require the client ID of a live subscription. The HTTP
parser operates on those streams without listening on a TCP port.

A second launch restores the window. The launcher requests shutdown with
a `stop` frame and a unique ID. The service releases its Gateway owner,
then echoes that ID in the parameters of `service.shutdown`. After the
acknowledgment the service exits. The Windows job owns the process tree.

## Native operations

Use these methods only after readiness. The launcher embeds its Windows architecture's
discovery rules and trusted catalog from the adapter release. Update the files in
[the rules directory](rules/) together before changing release versions.
Online installs require a signed selection from the Local Service.

| Method | Parameters and result |
| --- | --- |
| discovery.scan | Optional entries array of remembered manual entry paths. Set only to true for selection revalidation. Returns native installation facts deduplicated by agent and volume plus FileID |
| picker.installation | Returns facts for the selected file. Discovery reads metadata only |
| picker.workspace | Returns path for the selected directory |
| picker.adapter | Retains the selected ZIP for the next offline install |
| adapter.install | Pass agent_id and a verified asset for online downloads or an offline flag for imports. Streams received and total bytes. Returns adapter entry path and adapter_version after publication |
| adapter.verify | Pass agent_id. Rehashes the cached ZIP and compares the installed files before returning the same descriptor |

Both sources use a pinned size and SHA-256 before reading ZIP headers. Only
the stored-entry format of this catalog is supported. Publication uses a
fresh staging directory on the same volume. Damaged trees are quarantined.
Accept file selections only from the native picker.

## Workbench integration

The authenticated local service supplies connections in GET /status and
publishes connections.changed on the existing event stream. Use the
active window subscription for POST /api/connections with action scan,
add, later, ignore, restore, connect, offline, confirm or cancel. Include
the installation id for row actions. POST /api/agents/{agent}/pick-workspace
uses the native folder dialog and sends the entire updated grant set to
the current generation. A directory absent from the host catalog returns
workspace_unregistered. Open that project in the native agent first.

Empty profiles keep the original bridge startup path. The first managed
registration promotes the service to Gateway owner and uses an attach-only
bridge for R3. See [managed host control](../../../../docs/managed-host-control.md).
The service stores schema version 1 installations, connections, settings
and switch journals under config. The committed selection map is authoritative
on restart. No in-flight prompt or incomplete switch is replayed.

## Independent adapter updates

On the first online connection the signed latest index selects the adapter before
any cached package is checked. The bundled version is the minimum accepted version
and supplies the offline catalog. The integration lock pins the shared runtime.
The launcher checks the native Windows R3 manifest, launch contract 1 and minimum
Node version before publishing files. A missing or untrusted offer stops the
online install. Explicit offline imports remain available. Successful connections
persist the signed selection for offline recovery and later explicit updates.

For Windows installer payload assembly and verification, set ROVEWIRE_UPDATE_PUBLIC_KEYS
to a JSON array of absolute paths to Ed25519 SPKI public PEM files. Supply the
same files in the same order to both steps. The package verifier embeds the
normalized public keys in the Local Service and covers the module in the build
manifest. Without keys the service never queries the network for updates.
Deploy overlapping pins before switching signers. Retain the old pin until old
receipts have been replaced. Revocation requires shipping a trusted build with
that pin removed. An index cannot add a trusted key.

At startup and when opening update settings, the service reads the signed
index for its architecture under https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/.
Use `index.json` on x64 and `index-arm64.json` on ARM64. The maximum size is 64 KiB and the deadline is eight seconds. A
failed fetch or validation discards the in-memory offer. Only signed installation
receipts persist. They are verified again on startup, including offline.
The envelope contains a UTF-8 payload string and a base64 Ed25519 signature on
its exact bytes. The payload has format `rovewire-windows-<arch>-r3-v1` and an
adapters object keyed by known IDs. Each entry supplies version, notes,
size_bytes and sha256. New updates require six numeric components of one to six digits each.
The launcher downloads the same package as a first install from
https://github.com/Rovewire/Rovewire-Adapter/releases/download/v<version>/<id>-windows-<arch>-v<version>.zip.
The architecture must match the native process (`x64` or `arm64`).
Version components are compared numerically. Replaying an old index can hide releases but cannot install a
version at or below the selected version.

POST /api/connections accepts check-updates and update with an agent ID or
all. Only an explicit update requests a ZIP. The window cannot provide release
metadata. The authenticated service passes the verified asset to adapter.install
or adapter.verify. The launcher constructs the release path from known agent
and version, checks length and SHA-256, validates both package manifests and
publishes a separate directory per digest. Progress, errors and retry state are
per agent. A successful update atomically saves the signed selection without
draining hosts, changing grants or restarting sessions. The next registration
uses that selection after verifying the installed tree. Failed installs keep the
previous selection. Old directories are retained for running processes.
