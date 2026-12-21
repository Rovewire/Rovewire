# Desktop launcher 0.0.1

The shell resolves the bundle beside its executable and starts the bundled
Node runtime with the absolute entry point in `service/main.mjs`. Both runtime
executables, the service entry point and the web and resources directories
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

## desktop_ipc_v1

Each frame is a four-byte unsigned big-endian **byte count** followed by
one UTF-8 JSON object of 1 through 1,048,576 bytes. Do not send delimiters.
The service sends hello first. Wait for hello_ack before making requests.
The following exchange shows the JSON bodies in wire order. Replace the
placeholder with the inherited credential.

~~~json
{"type":"hello","protocol":"desktop_ipc_v1","token":"<credential>"}
{"type":"hello_ack","protocol":"desktop_ipc_v1","capabilities":["service.ready","browser.open","service.shutdown"]}
{"type":"request","id":"1","method":"service.ready","params":{"url":"http://127.0.0.1:4000/"}}
{"type":"result","id":"1","result":{}}
{"type":"request","id":"2","method":"browser.open"}
{"type":"result","id":"2","result":{}}
{"type":"request","id":"3","method":"discovery.scan"}
{"type":"error","id":"3","code":"unsupported_capability"}
{"type":"request","id":"4","method":"service.shutdown"}
{"type":"result","id":"4","result":{}}
~~~

IDs are nonempty strings of at most 128 UTF-8 bytes, unique for the
connection. Each request has one terminal result or error. The codec also
supports launcher progress and service cancellation for pending requests.

~~~json
{"type":"progress","id":"5","progress":{"completed":1}}
{"type":"cancel","id":"5"}
{"type":"error","id":"5","code":"cancelled"}
~~~

Cancellation is advisory. P1 operations complete synchronously. Reusing
an ID, cancelling a finished request, sending malformed data or failing
authentication closes the connection and ends the owned process tree.

Send service.ready once the HTTP listener is serving the workbench, within
30 seconds of Windows process creation. Use a literal 127.0.0.1 or [::1]
origin with an explicit nonzero port. Readiness opens the default browser.
Later browser.open requests and secondary launches reuse that exact URL.
If the first open returns browser_open_failed, retry with browser.open.
After the service.shutdown response, exit within five seconds. Windows
closes the job on all exit paths, including unexpected disconnection.
