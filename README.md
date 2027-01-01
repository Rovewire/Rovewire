<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/kit/01-Swift-vector/symbol-white.svg">
  <img src="assets/brand/b-swift.svg" width="72" height="72" alt="">
</picture>

# Rovewire

Rovewire is an open-source project for communication between devices and the agents and tools they run. The protocol lets paired peers discover each other's capabilities, send requests and events in either direction, and exchange results. Each owner chooses which operations others may run on their device.

The original reference workflow is a remote project test run. One peer offers its test runner and grants another peer access to a workspace. The requesting peer can disconnect while the tests run, then reconnect to retrieve the exit status and verify the report against the digest in the receipt.

## Install Rovewire on Windows

1. Download the **Windows setup EXE** for your CPU (`amd64` for Intel/AMD or `arm64` for Windows 11 on Arm) from the [desktop releases](https://github.com/Rovewire/Rovewire/releases).
   The installer includes the desktop runtime. You can install offline.
   Windows may display **Unknown publisher**. Check the release's SHA-256 or
   [verify the build provenance](scripts/distribution/README.md#verify-an-official-installer)
   before running it.
2. Run the installer and choose a folder. If you used a ZIP release, select
   the folder containing the original `Rovewire.exe`, or pick an empty folder.
   Both choices keep your existing settings and connections.
3. Choose whether to create a desktop shortcut. Setup also adds Rovewire to
   Start. To pin it to the taskbar or Start, select **Show shortcut** on the
   last page, then right-click the selected shortcut and choose the pin action.
   On Windows 11, you may need **Show more options**. You can also search
   for **Rovewire** in Start and right-click it there.

Rovewire opens a desktop window. Closing it can keep your tasks running
in the system tray. To stop the service before updating or uninstalling,
right-click the Rovewire tray icon and choose **Exit**. Minimizing keeps the
window on the taskbar. Use **Settings → Messages and notifications**
(设置 → 消息与通知) to choose whether to receive a notification when an Agent
finishes a turn. The default is to notify only when Rovewire is in the background.
The next installer shows the current and new versions and remembers your
folder. You can change it during an upgrade. Running the same version
again repairs the installation.

To uninstall, open **Windows Settings → Apps**, find **Rovewire** and
choose **Uninstall**. Keep local data to reuse it after reinstallation.
If you choose to erase it, confirm the removal of local settings,
connections, history, adapters and logs. This leaves external project
folders and separately installed host tools alone.

You can also [build Flutter Web from source](scripts/local-agents/README.md#running-from-source).
It runs separately with its own settings and drafts.

## Installing adapters

The Windows installer includes the matching adapter packages. Install your
Agent separately, then select **Connect** to use the verified bundled
adapter offline. For a manual import, download the ZIP and signed index from
the same [Adapter release](https://github.com/Rovewire/Rovewire-Adapter/releases).
Keep the matching pair together. Use `windows-x64` and `index.json` on AMD64,
or `windows-arm64` and `index-arm64.json` on ARM64. Native agent executables
must also match your CPU. Rovewire checks the matching update index when online and installs updates only on request.

## Connect two desktop workbenches

Open **Settings → Pairing and connections** (设置 → 配对与连接) on both
computers. Use builds with desktop pairing support on the same private IPv4
network. The network must allow multicast discovery and direct UDP traffic.

1. On the computer that runs the sessions, select **显示配对信息**.
2. On the other computer, select **连接其他电脑**. Check the device name
   and short ID, choose **连接**, and enter the case-sensitive 16-character
   code. Both the code and the locally generated QR symbol refresh every
   three minutes. Desktop clients use the code. QR scanning is reserved for
   a future mobile client.
3. Verify the name and short ID on both computers. Confirm on each side
   and choose whether others can control this computer. No projects are
   shared by default. Share selected workspaces or choose **全部共享** to
   include current and future workspaces. Each grant includes existing
   conversations. **危险选项** separately allows trusted peers to register
   an existing directory on this computer as a workspace.
4. Repeat with any trusted member to add another device. Members can
   access shared conversations and files, send messages, approve requests
   and remove other members. Pair only devices you trust.

Switch between **工作区** and **最近会话** in the sidebar, or filter by
device. Previously cached remote text is available offline. Use **管理缓存**
to clear selected items or all items in the current network. A manual
disconnect survives a restart. Use **恢复连接** to reconnect.

Keep networks separate to switch between them, or explicitly approve
**整合** to combine them. The combined network inherits the more permissive
grants, including enabled remote workspace registration. Members of either
network can then access shared projects and remove other members.

See [desktop pairing and access](apps/desktop/shared/service/README.md#desktop-pairing-and-access)
for permissions, network requirements and cache behavior.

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
