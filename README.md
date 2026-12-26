<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/kit/01-Swift-vector/symbol-white.svg">
  <img src="assets/brand/b-swift.svg" width="72" height="72" alt="">
</picture>

# Rovewire

Rovewire is an open-source project for communication between devices and the agents and tools they run. The protocol lets paired peers discover each other's capabilities, send requests and events in either direction, and exchange results. Each owner chooses which operations others may run on their device.

The original reference workflow is a remote project test run. One peer offers its test runner and grants another peer access to a workspace. The requesting peer can disconnect while the tests run, then reconnect to retrieve the exit status and verify the report against the digest in the receipt.

## Install Rovewire on Windows

1. Download the **Windows x64 setup EXE** from the [desktop releases](https://github.com/Rovewire/Rovewire/releases).
   Check the SHA-256 shown in that release's notes if you want to verify your download.
2. Run the installer and choose a folder. If you used a ZIP release, select
   the folder containing the original `Rovewire.exe`, or pick an empty folder.
   Both choices keep your existing settings and connections.
3. Choose whether to create a desktop shortcut. Setup also adds Rovewire to
   Start. To pin it to the taskbar or Start, select **Show shortcut** on the
   last page, then right-click the selected shortcut and choose the pin action.
   On Windows 11, you may need **Show more options**. You can also search
   for **Rovewire** in Start and right-click it there.

Rovewire opens the workbench in your default browser. To stop the local
service before an update or removal, use **Settings → Exit Rovewire**.
The next installer shows the current and new versions and remembers your
folder. You can change it during an upgrade. Running the same version
again repairs the installation.

To uninstall, open **Windows Settings → Apps**, find **Rovewire** and
choose **Uninstall**. Keep local data to reuse it after reinstallation.
If you choose to erase it, confirm the removal of local settings,
connections, history, adapters and logs. This leaves external project
folders, browser data and separately installed host tools alone.

## Installing adapters

The Windows app checks the [latest signed index](https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/index.json) on first connection.
It verifies the selected archive before starting the adapter. If the index is unavailable,
retry or import the matching official ZIP offline. If the desktop build does
not include that adapter in its catalog, place the signed `index.json` from
the same release beside the ZIP before selecting it. Later updates require
an explicit request.

## Current status

Use the [local acceptance page](scripts/local-agents/README.md) with matching [host connectors](https://github.com/Rovewire/Rovewire-Adapter). The Gateway requires `host_session_v1_r3`. Session calls use `host_exchange` with revision 3. The device file service can deliver and save a file before a conversation exists. Each session needs a separate grant to use that file.

| Component | What to read |
| --- | --- |
| Node Core and protocol | [Core portability and durability](docs/design/r1-a-core-hardening.md), [protocol specification](crates/protocol/README.md) |
| Gateway | [Session handshake, operations and file delivery](docs/design/host-session-r3.md), [local lifecycle](docs/design/adapter-lifecycle.md) |
| Replica | [Replay, snapshots, and offline reads](docs/design/r1-a-replica-sync.md) |
| Host Adapter | [Attempt lifecycle, projection, and recovery](docs/design/r1-a-host-adapter.md) |
| Agent host connector | [R3 operations and limits](docs/design/host-session-r3.md), [local build instructions](https://github.com/Rovewire/Rovewire-Adapter) |
| Workbench UI | [Responsive navigation, conversation rendering, settings and context sections](docs/design/workbench-ui.md) |

To run the Rust workspace checks used by [CI](.github/workflows/protocol-interoperability.yml):

```sh
cargo test --locked --workspace --all-targets
```

These checks do not replace real-host or cross-device qualification.

## Dependency policy

`cargo deny check` enforces the license allowlist, advisory database, and source
policy in `deny.toml`. The [dependency policy workflow](.github/workflows/dependency-policy.yml)
also checks Core, Gateway, Replica, and Host Adapter on Linux, Windows, and
macOS. Dependabot proposes Cargo and GitHub Actions updates weekly.

The monochrome symbol, wordmarks and icons are available in the [brand assets](assets/brand). Licensing is defined [by component](LICENSE.md).
