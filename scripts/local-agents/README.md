# Local host status on Windows and WSL

This entry point is for the prepared Ubuntu checkout on this PC. It uses the sibling
Rovewire-Adapter checkout, the WSL runtime directory in paths.mjs and the pinned
Ubuntu path in create-shortcut.sh. It does not install tools or build on startup.

In Ubuntu, run `./start.sh` from the worktree root. Use `./start.sh --no-open`
to keep the browser closed. In Windows Explorer, double-click the local
`Rovewire.lnk` shortcut in that same folder. It runs Bash through wsl.exe
with a Windows working directory. Check the path in
any Windows security prompt. The browser opens http://127.0.0.1:17860/ after
the Windows HTTP response matches the service instance reported through WSL.
Reopening the file checks the existing service and opens another browser tab.

To create a missing shortcut on this PC, run
`./start.sh --shortcut` in Ubuntu from the
prepared worktree. The generated shortcut stays local. Opening a batch file
on a WSL share can cause a UNC working directory warning before the script runs.

The status page is read-only. A catalog entry confirms local model configuration.
Only a successful marked reply with matching native and provider models verifies
access. The result and timestamp of the most recent explicit check survive a restart.
The native DSH page keeps its own authentication on port 17861.

Run these commands in the prepared worktree in Ubuntu.

```bash
./start.sh status
./start.sh stop
```

The commands also accept `-status`, `--status`, `-stop` and `--stop`.
When the service is already offline, status and stop report this and exit with code 3.

Only `./start.sh verify`, `./start.sh verify-pi` and `./start.sh verify-dsh`
send a new prompt, one per selected connected host.
These actions can incur provider charges. A failed verification exits with code 5.
Status exits with code 3 when the service is absent and 4 during startup.
Stop uses a private Unix socket and shuts down the owned bridge and child
processes. A busy port is a diagnostic. Stop the other listener separately or
use stop and start again after resolving the conflict.

The profile uses the fixed OpenAI-compatible endpoint and model in paths.mjs.
Each adapter package has a separate ignored .env.local-agents file containing
only its credential. Use private file permissions and check ignore and tracking
rules before provisioning. The isolated fetch hook adds credentials only to
the configured model request. It records HTTP status and model identifiers
without storing request bodies or authentication headers. No provider
credentials are needed to open the status page.

Keep the runtime directory and the sibling checkout in place. The runtime
includes the Gateway binary, the DSH installation, the isolated workspace,
native sessions, service identities, and the verification history. Do not
publish these directories or copy them into a project.
