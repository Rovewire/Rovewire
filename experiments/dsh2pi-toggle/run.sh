#!/usr/bin/env bash
# Builds the real Gateway binary and the Native API probe example in WSL, then
# runs the dsh2pi config-toggle harness. Must be executed inside WSL:
#
#   wsl.exe --exec bash -c 'cd /mnt/d/coding/Rovewire/.worktrees/dsh2pi-gateway-config && bash experiments/dsh2pi-toggle/run.sh'
#
# The native Windows Rust build is not used: this host has no MSVC linker/cl and
# the GNU cc1, so the Gateway is built and run with the WSL toolchain.
set -euo pipefail

export PATH="/root/.cargo/bin:${PATH}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/dsh2pi-gateway-target}"
export PI_ROVEWIRE_DIR="${PI_ROVEWIRE_DIR:-/mnt/d/coding/Rovewire/.worktrees/pi-Rovewire}"
export ROVEWIRE_GATEWAY_BIN="${ROVEWIRE_GATEWAY_BIN:-$CARGO_TARGET_DIR/debug/rovewire-gateway}"
export DSH_STDIO_PEER_BIN="${DSH_STDIO_PEER_BIN:-$CARGO_TARGET_DIR/debug/examples/dsh_stdio_peer}"
export SUMMARY_OUT="${SUMMARY_OUT:-$REPO_ROOT/docs/evidence/dsh2pi-toggle-summary.json}"

echo "== building rovewire-gateway ==" >&2
cargo build -p rovewire-gateway --bin rovewire-gateway >&2
echo "== building dsh_stdio_peer example ==" >&2
cargo build -p rovewire-gateway --example dsh_stdio_peer >&2

mkdir -p "$(dirname "$SUMMARY_OUT")"
echo "== running harness ==" >&2
node "$REPO_ROOT/experiments/dsh2pi-toggle/run.mjs"
