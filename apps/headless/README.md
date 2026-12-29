# Linux headless service

Run from the repository root with Node.js 24, Cargo and the integration ZIP named in
`apps/desktop/shared/adapter-assets.lock.json`. The staging command verifies the
archive against the lock. Use a new output directory and a separate private data
directory owned by the service account.

```sh
cargo build --locked --release -p rovewire-gateway --bin rovewire-gateway
node apps/headless/stage.mjs --integration "$INTEGRATION_ZIP" \
  --gateway "${CARGO_TARGET_DIR:-target}/release/rovewire-gateway" --out ./headless-build
mkdir -m 700 "$HOME/rovewire-data"
node headless-build/main.mjs --data "$HOME/rovewire-data"
```

Keep the process in the foreground or supervise it as the service account.
Wait for the JSON status line with `ready` set to true. Send SIGUSR2 to that
Node process to read status again. SIGTERM and SIGINT request an orderly stop.
A second process using the same data directory will exit with an error.
The entry point starts the gateway without a browser workbench or Flutter.
It does not authorize a remote client or create an invitation.

To check startup, shutdown and isolation on Linux with procfs mounted, run
`ROVEWIRE_HEADLESS_ENTRY="$PWD/headless-build/main.mjs" node --test apps/headless/main.test.mjs`.
The test uses fresh temporary profiles.
