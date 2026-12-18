# Local streaming acceptance page on Windows and WSL

This entry point serves the local acceptance page at `http://127.0.0.1:17860/` for both isolated real hosts (`DSH 0.3.0-rc.2` and `Pi 1.8.0`) on this PC. It uses the sibling `Rovewire-Adapter` worktree and the isolated WSL runtime directory in `paths.mjs`. It does not install packages or rebuild on startup.

## Launch, status, and stop

In Ubuntu, run from the Stage 4A worktree root (`/home/17765/Rovewire/.worktree/local-agents-04/Rovewire`):

```bash
./start.sh              # Start (or reuse) services and open http://127.0.0.1:17860/
./start.sh --no-open    # Start (or reuse) services without opening a browser tab
./start.sh status       # Check Gateway, DSH, and Pi status (also accepts -status/--status)
./start.sh stop         # Stop only this instance's processes (also accepts -stop/--stop)
./start.sh --shortcut   # Create/refresh Windows Explorer shortcut Rovewire.lnk
```

In Windows Explorer, double-click `Rovewire.lnk` in the same folder (`\\wsl.localhost\Ubuntu\home\17765\Rovewire\.worktree\local-agents-04\Rovewire`).

## Ports and isolation

- `127.0.0.1:17860` — Same-origin acceptance page + `/api/*` + `/api/events` SSE + `/status`
- `127.0.0.1:17861` — Native DSH home page (preserved with its own authentication)
- `127.0.0.1:17862` — DSH host adapter
- `127.0.0.1:17863` — Pi host adapter (with `--tools read,bash,grep,find,ls,write,edit` and operator-approved local extension `pi-local-ext.js`)
- `127.0.0.1:17864` (UDP) — Rovewire Gateway bridge (authenticated R2 connector handshake and `ROVEWIRE_R2_CONTROL_GRANTS`)

All requests require `Host: 127.0.0.1:17860`; POST requests also enforce `Origin: http://127.0.0.1:17860`. Provider credentials remain under the isolated runtime root (dsh.key and pi.key, mode 600).

## Capabilities in Stage 4A

- Browse, filter (`等我处理` / `运行中` / `最近` / `全部`), search, create, and switch DSH and Pi sessions with independent offline/error/empty banners and per-session draft preservation.
- Real-time incremental text streaming via `live.baseline` + `live.pull` forwarded over SSE (`/api/events`) and reconciled with `history.page` and tool results without duplicates.
- Turn cancellation (`attempt.cancel`) with host abort confirmation (`agent_settled_aborted`) and post-cancel queue inspection (`queue.update` on DSH).
- Native interaction responses (`interaction.respond`) for DSH (`approval`, `question`) and Pi (`confirm`, `select`, `input`, `editor`), preventing duplicate answers.
- `@` file/session discovery and `/` command dispatch (`input.candidates` / `command.invoke` on Pi; local UI commands separated from host commands; unknown `/` commands blocked locally and never sent to the model).
- Choose `添加文件` before or after creating a session. Wait for `已送达`, then use `另存` to save the verified copy to the isolated receiver's `home/Downloads` directory. An existing file always gets a separate numbered copy.
- Select delivered files in the intended session and send a message. If the host refuses the input, the message remains in the composer. Uncheck the file to send text alone, or reuse it in another authorized session. A receipt alone does not show that the host read the content.
- The local test profile stores the receiver and runtime under `.temp/local-agents-04` in the workspace. Keep this directory when restarting. The workspace demo directory contains no transfer state. This launcher expects prebuilt sibling adapters, Gateway, isolated runtime dependencies and local credentials.

## Local connector controls

Pi 2 listens on loopback TCP 17865. Both installations share the session directory. Each has a separate adapter store, token and outbox. Each entry in `pi_hosts` identifies the device, runtime_env, install_instance and host_config. The connector instance_id is the lowercase SHA-256 of the compact UTF-8 JSON array of these four strings in order. Use distinct workspace IDs for distinct roots. The singular `pi_host` remains available for one attach connection. Discovery uses R2 host.describe. The process status probe reports the first Pi address.

Closing a tab detaches the view. Pause addresses the displayed execution. Run `./start.sh disable-pi`, `disable-pi2` or `disable-dsh` for the current service lifetime. DSH keeps serving its own interface. A new start after `./start.sh stop` enables all three connectors. Stop exits the whole isolated profile, including native DSH work. Pi cannot detect external terminal occupancy. Sessions missing creation evidence for this installation and peer are read-only. Never open a managed Pi file concurrently in an external writer.
