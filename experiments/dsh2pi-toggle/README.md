# Pi attach and recovery check

On Linux or WSL, install dependencies with `npm ci` and run `npm run build` in
the adjacent `Rovewire-Adapter/packages/pi`. Set `PI_ROVEWIRE_DIR` to its
absolute path for a different checkout. From the runtime repository run

```sh
bash experiments/dsh2pi-toggle/run.sh
```

The harness starts the external Pi adapter and Gateway separately. It checks
that the Gateway leaves Pi alive on shutdown, then restarts both and verifies
the same native session, two provider calls, grant denial and replay. With Pi
disabled it probes Gateway negotiation and lookup over the native wire.
The Pi requests use the local adapter client directly. For authenticated
Gateway-to-adapter traffic run the separate conformance test after building Pi.

```sh
PI_ROVEWIRE_REAL=1 cargo test --locked -p rovewire-gateway --test real_pi_adapter -- --ignored
```

State and the model fixture are isolated. The summary defaults to
`target/dsh2pi-toggle-summary.json` and can be redirected with `SUMMARY_OUT`.
The earlier spawn-mode summary in docs/evidence is historical.
