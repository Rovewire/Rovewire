# Run the Flutter workbench from source

## Running from source

Use Linux or WSL with Node 24 at `/usr/bin/node`, Flutter 3.50.2 on PATH,
Bash and `flock`. Install the Rust toolchain for the Gateway. The Web and
desktop clients share [one Flutter UI](../../packages/ui/lib). The Web
service has its own process and data directory. Closing a tab leaves it
running. Drafts are local to the browser profile and origin.

1. From the repository root, build the Gateway and Web client. The first build
   needs network access for SDK and package downloads. CanvasKit and fonts
   are served locally at runtime.
2. Download the integration archive identified by `asset` and `tag` in
   [the adapter lock](../../apps/desktop/shared/adapter-assets.lock.json)
   from the [adapter releases](https://github.com/Rovewire/Rovewire-Adapter/releases).
3. Set the paths below and start the service. Open the **printed URL**.
   If the default port is occupied the service uses an available port.

~~~sh
cargo build --locked -p rovewire-gateway
./start.sh build
export ROVEWIRE_GATEWAY_BIN="$PWD/target/debug/rovewire-gateway"
export ROVEWIRE_ADAPTER_INTEGRATION=/absolute/path/to/the/pinned-integration.zip
./start.sh
~~~

Use `./start.sh status` to inspect readiness and `./start.sh stop` to
stop this profile. Stop before replacing the build. To serve a build
from another directory set `ROVEWIRE_WEB_ROOT` to its absolute path.
Only the approved release files are served. The service verifies the
archive length, SHA-256 and integration contract before using it.

The local service starts without a desktop launcher. Native installation
discovery, tray actions and operating-system pickers belong to the desktop
application. To use a configured host in the Web client, supply its
profile as described below. The development service listens on loopback.
For a remote workstation, forward the printed port through an authenticated
SSH tunnel and open the forwarded loopback address.

On Windows with a WSL checkout, run `start.bat build`, then `start.bat`
from a terminal. For environment-specific paths, use the shell commands
inside WSL. For a foreground service, use
`scripts/local-agents/run.sh serve --adapter-integration <zip>`.

## Building a controller for paired sessions

Use the same Gateway and integration archive as above. With the profile stopped,
run these commands from the repository root.

~~~sh
./start.sh build-controller
ROVEWIRE_WEB_ROOT="$PWD/apps/web/build/controller" ./start.sh
~~~

On Windows, `start.bat build-controller` builds the same client. Run the
second command in WSL to select that output for the local service.
The standard `build` command still writes to `apps/web/build/web`.

Open **Pairing and connections** and connect to a computer that is displaying
a pairing code. The controller shows only workspaces shared with that device.
It can reconnect and open remote sessions. Local Agent setup, directory grants
and adapter updates are omitted. The service and the paired computer continue
to enforce permissions.

## Testing a desktop service bundle

The [staging script](stage.mjs) builds a service fixture, including the
pinned integration runtime. It requires the [launcher protocol](../../apps/desktop/shared/launcher/README.md).
The startup tests provide a launcher and a window connection.

~~~sh
ROVEWIRE_TEST_WEB_ROOT="$PWD/apps/web/build/web" node --test scripts/local-agents/*.test.mjs
~~~

## Using the workbench

Open the address printed at startup. The available actions depend on the connected host.

Choose a workspace and an Agent to start a conversation. Use **搜索** or Ctrl+K (⌘K on macOS) to search the loaded sessions. The filter menu lets you group the list by workspace, by Agent or by both. When more history is available, load another page to include it in the search.

On a wide screen, drag the dividers to resize the sidebars. Use Ctrl+B (⌘B on macOS) to toggle the session list. Open **摘要** in the conversation header to see available outputs, tasks, plans, sources or changes. Expand tool calls in the conversation for more detail. Back or Esc returns to the previous view. Ctrl+, (⌘, on macOS) opens settings. Search there to jump directly to a control.

Press Enter to send and Shift+Enter to insert a line break. During a Codex run, Enter steers and Ctrl+Enter (⌘Enter) queues the next turn. Other hosts can offer follow-up, queue or steering actions in the send menu. Choose a model to see its reasoning levels. **下次发送** identifies choices the host has acknowledged for the next message. If the host cannot confirm the target model, check the model before choosing a reasoning level again.

Review requests in the reply area. For questions that allow your own answer, type directly in the field under the choices. On multi-select questions you can keep your choices and add a note. If the connection drops while you answer, Rovewire checks the result when connected. Submit again only if the question is still open and the form allows it.

### Previewing workspace files

When the connected session has permission to browse its workspace, open the right panel in the conversation header. Select a folder to expand it or type part of a name or relative path in **筛选文件**. A large workspace can return a partial list. Open a folder or narrow the filter to find a specific file.

Select a file to preview it in a tab. Use **查看源码** for the text behind a Markdown preview. The panel also supports UTF-8 text and small, static PNG, JPEG and WebP images. You can copy a relative path or reload a file.

On a phone, long source lines wrap by default. Turn off **自动换行** to see the original line numbers and scroll horizontally. Each file tab remembers your choice until you close it or switch sessions. Return to the file tree to choose another file. On a wide display, **摘要** opens over the conversation while the files stay visible.

The panel is read-only. It omits links, many hidden or sensitive files and some generated directories. Large files have a limited preview or a size notice. Grant access only to directories you intend to share with that installation. A filename filter cannot identify every secret.

## Configuration

Runtime state defaults to `.local-agents` under the repository root and can be customized via environment variables or an untracked `profile.json` placed inside the runtime state directory:

- `ROVEWIRE_LOCAL_STATE` — isolated runtime state directory (default: `<repo>/.local-agents`)
- `ROVEWIRE_LOCAL_ARTIFACTS` — directory holding prebuilt Gateway binary, DSH runtime, and operator credential files (`dsh.key` / `pi.key`, mode `0600`)
- `ROVEWIRE_ADAPTER_PACKAGES` — path to built `Rovewire-Adapter/packages` (default: `../Rovewire-Adapter/packages`)
- `ROVEWIRE_GATEWAY_BIN` — path to `rovewire-gateway` binary
- `ROVEWIRE_DSH_BIN` — path to installed DSH CLI entry point
- `ROVEWIRE_LOCAL_PROVIDER`, `ROVEWIRE_LOCAL_MODEL`, `ROVEWIRE_LOCAL_BASE_URL` — local OpenAI-compatible provider routing settings
- `ROVEWIRE_LOCAL_IMAGE_INPUT=1` or `"imageInput": true` in `profile.json` enables image input for the generated DSH and Pi model profiles. Set this only for a provider and model that accept images. The environment overrides the profile. Use `0` to disable image input.

Restart the workbench after changing the profile. For example, run `./start.sh stop` followed by `ROVEWIRE_LOCAL_IMAGE_INPUT=1 ./start.sh`. Image messages require both host support and a matching active provider and model. By default the generated profiles accept text input, and Pi can still attach ordinary files. Other installations keep their advertised capabilities.

## Ports and isolation

- `127.0.0.1:17860` — Self-hosted Flutter release + `/api/*` + `/api/events` SSE + `/status`
- `127.0.0.1:17861` — Native DSH home page (preserved with its own authentication)
- `127.0.0.1:17862` — DSH host adapter
- `127.0.0.1:17863` — Pi host adapter (with `--tools read,bash,grep,find,ls,write,edit` and operator-approved local extension `pi-local-ext.js`)
- `127.0.0.1:0` (UDP) — Gateway-assigned ephemeral port (authenticated R3 connector handshake and `ROVEWIRE_R3_CONTROL_GRANTS`)
- `127.0.0.1:17865` — Secondary Pi host adapter (`pi2`, sharing session storage with separate adapter store and token)

The HTTP server tries 17860 first and binds an ephemeral port on conflict. Requests must use the actual loopback Host. Any Origin must match. POST also requires the exact Origin and the per-instance X-Rovewire-Session header returned by GET /status. Keep this value in memory. Provider credentials remain under the isolated artifacts root (`dsh.key` and `pi.key`, mode `0600`).

## Local connector controls

Each entry in `pi_hosts` identifies `(device, runtime_env, install_instance, host_config)`. The connector `instance_id` is the lowercase SHA-256 of the compact UTF-8 JSON array of these four strings in order. Use distinct workspace IDs for distinct roots.

Closing a tab detaches the view. Pause addresses the displayed execution. Run `./start.sh disable-pi`, `disable-pi2` or `disable-dsh` for the current service lifetime. DSH keeps serving its own interface. A new start after `./start.sh stop` enables all configured connectors. Stop exits the whole isolated profile, including native DSH work. Sessions missing creation evidence for this installation and peer open read-only. Never open a managed Pi file concurrently in an external writer.

## R3 installation and handoff

Build the matching Gateway and Adapter packages first. The shared Node transport comes from common. The service requires host_session_v1_r3. Keep the entire set together and use a fresh state directory. Startup only negotiates and lists authorized workspaces. An explicit verify command can send a real model request.

For Windows native use, run launch.ps1 -Native in a foreground terminal. Use a separate terminal for launch.ps1 -Native status or stop. Supply ROVEWIRE_LOCAL_STATE on local Windows storage, ROVEWIRE_GATEWAY_BIN pointing to the Windows executable and the integration archive. For optional agents, supply ROVEWIRE_ADAPTER_PACKAGES and the corresponding installation variables. Leave the WSL stack stopped while using the same ports. In WSL, explicitly configured installations run alongside the default DSH and Pi hosts.

Each variable points to a private JSON file. Build the selected Adapter package with `npm ci` and `npm run build` in its package directory before starting the workbench.

| Installation variable | Adapter package directory | Host reference | Loopback port |
| --- | --- | --- | --- |
| `ROVEWIRE_CODEX_INSTALLATION` | `codex` | `codex:local` | 17866 |
| `ROVEWIRE_CLAUDE_CODE_INSTALLATION` | `claude-code` | `claude-code:local` | 17867 |
| `ROVEWIRE_ANTIGRAVITY_INSTALLATION` | `antigravity` | `antigravity:local` | 17868 |

Set `home`, `state`, `workspace` and `exe` to absolute same-platform paths. Create the three directories first and keep them separate. Use a dedicated empty home and private state per installation. For Codex, `exe` is optional. Never assert `verified_writer` without independently checking the storage generation and exact binary. Authenticated access to the configured workspace gives the local requester write and control access. Do not share the local browser session.

Claude Code uses `.claude` inside its isolated home. Set `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_MODEL` in the launcher environment as needed. On native Windows, `CLAUDE_CODE_GIT_BASH_PATH` can point to the Git Bash executable. Only the Claude Code adapter receives these settings. Keep credentials out of the installation files.

Antigravity can [reuse a saved OS sign-in](https://antigravity.google/docs/install/?tab=cli) even with an empty `home`. The workbench launcher drops `GEMINI_API_KEY` from its environment. Before sending a message, run `agy login --status` with the configured executable under the same OS user and profile as the connector. If the account must be separate, run the connector under a dedicated OS user or in a container without access to the desktop keyring.

For both CLI adapters, `/status` reports the Gateway connection. Automatic provider verification skips these installations. Send a test message only after confirming the intended account and workspace. A test message can use provider quota.

A pending count only indicates a request. Open the conversation and explicitly choose to answer. Check the offered scope before confirming. Pending settings apply on a subsequent turn. During cooling the release control requests process exit. If external occupancy is unknown, check the original application before explicitly attempting a continuation.

## Workspace import and shared Codex testing

Build the matching Gateway with the `workspace-plan` command and the corresponding adapter packages. Open the new conversation panel and expand **添加目录与导入历史**. For each installation choose **全部工作区** (preselected) or **仅已有工作区** and click **导入**. Until the first selection only configured roots are mounted. Importing all authorizes the local requester to use eligible roots of that installation. The local profile stores the choice across restarts.

Enter an absolute path and choose **添加或新建目录** to add an explicit workbench directory. Its parent must already exist. Choose the directory and then an Agent to start a conversation. Explicit roots can be mounted by all eligible local installations. The core canonicalizes directory paths, groups aliases and keeps native IDs scoped by installation. Discovery alone grants no access to another installation. A missing drive or unavailable plugin is skipped at startup. Changes made while sessions are attached are saved for the next workbench start to avoid stopping the current conversation.

For the isolated Codex shared-server test only, the installation accepts `shared_endpoint` pointing to the bridge's private descriptor. Enable `register_projects` to reuse or create a project on new thread creation. During a Codex turn, press Enter to guide the current turn or Ctrl+Enter (⌘Enter) to queue text for the next turn. The queue shortcut requires an active turn. The menu offers the same choices. A stale submission preserves the draft. Existing private desktop launches cannot acquire a shared endpoint retroactively. A standalone installation cannot steer a turn held by another private server.

## Check large histories over loopback

Run `node --test scripts/local-agents/lan-session.test.mjs` from this
repository's root. Set `ROVEWIRE_GATEWAY_BIN` to the Gateway executable
and `ROVEWIRE_COMMON` to the built adapter common package directory
containing `dist`. To include the on-disk transcript test, also set
`ROVEWIRE_CLAUDE_HOST` to the absolute path to the built Claude Code
connector's `dist/host.js`. Use a compatible build of the common package.

The test creates two temporary desktop profiles and a synthetic JSONL
file. It measures time to the first visible rows and the verified view
separately. A provisional tail must remain read-only and out of the offline
cache. After verification the test pages back, disconnects and reads the
cache. It appends two messages, reconnects and measures the incremental
refresh. It then rewrites a record halfway through the file and appends
two more messages in the same interval. The old view must be replaced and
the rewritten record must appear at its original position. No agent executable or account is required.
The file defaults to 18 MiB. With sufficient temporary space, set
`ROVEWIRE_HISTORY_STRESS_MIB=1024` to exercise a 1 GiB transcript. The
reported page sizes measure serialized display rows before transport
framing. The cache size measures the file on the controller.
