<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/kit/01-Swift-vector/symbol-white.svg">
  <img src="assets/brand/b-swift.svg" width="72" height="72" alt="">
</picture>

# Rovewire

Rovewire is an open-source project for communication between devices and the agents and tools they run. The protocol lets paired peers discover each other's capabilities, send requests and events in either direction, and exchange results. Each owner chooses which operations others may run on their device.

The original reference workflow is a remote project test run. One peer offers its test runner and grants another peer access to a workspace. The requesting peer can disconnect while the tests run, then reconnect to retrieve the exit status and verify the report against the digest in the receipt.

## Current status

R1-A integrates Node Core, Gateway, Replica, and a controlled Host Adapter on this repository's main branch ([integration PR #228](https://github.com/Rovewire/Rovewire/pull/228)). Main also carries the optional [`host_session_v1` contract](docs/design/dsh2pi-host-session-wiring.md), the Gateway lifecycle and attach bridge ([#253](https://github.com/Rovewire/Rovewire/pull/253)–[#257](https://github.com/Rovewire/Rovewire/pull/257)). The separate [DSH plugin](https://github.com/Rovewire/dsh-Rovewire) has a Gateway client, the DSH sidebar and an isolated Web lab; the [Pi connector](https://github.com/Rovewire/pi-Rovewire) implements the Pi side. A WSL-hosted real chain passed at the recorded run revisions; a current-main rerun and a Windows-native real-stack package run are not recorded. See the [verification split](https://github.com/Rovewire/dsh-Rovewire/blob/main/docs/r1-native-dsh-lab.md#verification-split) before treating a lab run as evidence for a deployed host or a real cross-device Gateway.

| Component | What to read |
| --- | --- |
| Node Core and protocol | [Core portability and durability](docs/design/r1-a-core-hardening.md), [protocol specification](crates/protocol/README.md) |
| Gateway | [Wire and flow control](docs/design/r1-a-gateway-wire.md), [Native API contract](docs/design/r1-a-native-api-freeze.md) |
| Replica | [Replay, snapshots, and offline reads](docs/design/r1-a-replica-sync.md) |
| Host Adapter | [Attempt lifecycle, projection, and recovery](docs/design/r1-a-host-adapter.md) |
| Agent host connector | [Experimental R2 subset](docs/design/host-session-r2.md), [Frozen `host_session_v1` decisions](docs/design/dsh2pi-host-session-wiring.md), [interactive sessions: attachments, streaming, slash/`@`](docs/design/dsh2pi-interaction-and-streaming.md), [Pi connector](https://github.com/Rovewire/pi-Rovewire) |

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
