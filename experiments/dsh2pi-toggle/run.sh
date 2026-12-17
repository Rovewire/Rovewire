#!/usr/bin/env bash
# Run from a native Linux checkout with the adjacent Pi adapter built.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$REPO_ROOT/target}"
export PI_ROVEWIRE_DIR="${PI_ROVEWIRE_DIR:-$REPO_ROOT/../Rovewire-Adapter/packages/pi}"
export ROVEWIRE_GATEWAY_BIN="${ROVEWIRE_GATEWAY_BIN:-$CARGO_TARGET_DIR/debug/rovewire-gateway}"
export DSH_STDIO_PEER_BIN="${DSH_STDIO_PEER_BIN:-$CARGO_TARGET_DIR/debug/examples/dsh_stdio_peer}"
export SUMMARY_OUT="${SUMMARY_OUT:-$CARGO_TARGET_DIR/dsh2pi-toggle-summary.json}"

echo "== building rovewire-gateway ==" >&2
cargo build --locked -p rovewire-gateway --bin rovewire-gateway >&2
echo "== building dsh_stdio_peer example ==" >&2
cargo build --locked -p rovewire-gateway --example dsh_stdio_peer >&2

mkdir -p "$(dirname "$SUMMARY_OUT")"
echo "== running harness ==" >&2
node "$REPO_ROOT/experiments/dsh2pi-toggle/run.mjs"
