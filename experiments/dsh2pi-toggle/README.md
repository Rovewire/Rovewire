# dsh2pi config-toggle harness

End-to-end proof that the existing Gateway `pi_host` configuration switch
actually controls the local Pi adapter lifecycle on this machine:

- the **real** `rovewire-gateway` binary (built in WSL) is the only thing that
  spawns and stops the adapter;
- the Gateway appends the canonical `pi-rovewire serve` args after the operator
  `spawn.args`, and the **real** adapter CLI accepts them;
- the adapter drives **real Pi 1.8.0** against the documented mock OpenAI
  provider, using an isolated agent/session/home tree and a prewritten isolated
  `models.json`.

Scope: this proves the **local configuration and process lifecycle only**. It
does **not** implement or exercise the unapproved host-session wire contract and
does **not** provide any DSH-to-Pi access. The Gateway still advertises only its
existing `native_api` / `session_pull` capabilities.

## Why WSL

The native Windows Rust build is not usable on this host: there is no MSVC
`link.exe`/`cl.exe` (Git's `/usr/bin/link.exe` shadows the linker) and the GNU
Windows toolchain's bundled `x86_64-w64-mingw32-gcc.exe` lacks `cc1.exe`, so
`ring`'s C build fails. Everything below runs with the WSL Ubuntu toolchain. No
native Windows Gateway run is claimed.

## Prerequisites

- WSL Ubuntu with the Rust toolchain (`/root/.cargo/bin`) and Node.js.
- The adapter repo at `/mnt/d/coding/Rovewire/.worktrees/pi-Rovewire` with:
  - `dist/cli.js` and `dist/client.js` built (`npm run build`),
  - Pi 1.8.0 installed at `node_modules/@earendil-works/pi-coding-agent`
    (the adapter's dev dependency),
  - `tests/support/mock-openai.mjs`.
- Override locations with `PI_ROVEWIRE_DIR` if the adapter lives elsewhere.

## Run

```bash
wsl.exe --exec bash -c 'cd /mnt/d/coding/Rovewire/.worktrees/dsh2pi-gateway-config && bash experiments/dsh2pi-toggle/run.sh'
```

`run.sh` builds `rovewire-gateway` and the `dsh_stdio_peer` example into
`CARGO_TARGET_DIR` (default `/tmp/dsh2pi-gateway-target`), then runs
`run.mjs`. The harness exits `0` on success and `1` on any failure. It writes a
sanitized JSON summary to `docs/evidence/dsh2pi-toggle-summary.json` (override
with `SUMMARY_OUT`). No token, user path, or non-synthetic prompt content is
written to the summary.

All state is created under a fresh `/tmp/dsh2pi-toggle-*` directory with an
isolated `HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, and XDG
dirs. The user's real Pi/DSH config, sessions, credentials, and extensions are
never read. Adapters are detected/killed by matching the harness's own temp root
in the process arguments, so unrelated processes are left alone.

## What each phase proves

1. **Enabled + spawn** — the Gateway spawns exactly one adapter on the configured
   loopback `pi_host.address`; the adapter process argv contains all seven
   appended supervisor flags and the compact `--workspaces-json`, and does not
   contain the token value. Through the adapter client, a session is created and
   one real turn is submitted through the mock provider; the native session id
   and JSONL path are captured.
2. **Restart and re-enable** — after the Gateway stops, the adapter is gone and
   the port is closed. A second Gateway (same instance/data/agent/session dirs,
   `create_peers` removed, `continue_peers` kept) recovers the same instance and
   history: the catalog lists the original native session, opening it read/write
   by native id succeeds, the history marker appears exactly once, a second
   serial message is appended to the same JSONL (inventory unchanged), and
   `create` is denied with `grant_denied`. Restarting does not itself run a Pi
   prompt.
3. **Disabled** — a third Gateway with `pi_host.enabled=false` spawns no adapter,
   nothing listens on the address, a direct adapter client connection fails, and
   the mock provider sees zero new requests. The Gateway still starts and serves
   its Native API: `lookup` returns `gateway_unavailable`, and Hello still selects
   exactly `["native_api","session_pull"]` (no new capability; DSH path
   unaffected).
4. **Zero execution and auth** — with the adapter running, an unknown peer and a
   peer without a continue grant are denied (`grant_denied`) with zero Pi prompts
   and zero provider requests; replaying the same `request_id` returns the
   recorded result without re-executing.

## Observed counts (last run)

| Signal | Value |
| --- | --- |
| Provider (Pi) requests total | 2 |
| Pi prompt turns executed | 2 |
| Prompt attempts denied (`grant_denied`) | 3 |
| Adapter processes spawned by the Gateway (enabled phases) | 2 |
| Provider requests for first turn (phase 1) | 1 |
| Provider requests from restart second turn (phase 2) | 1 |
| Provider requests caused by restart itself | 0 |
| Provider requests during disabled phase | 0 |
| Provider requests during auth-denial / replay phase | 0 |
| Adapter processes while disabled | 0 |
| Native API `lookup` code (disabled phase) | `gateway_unavailable` |
| Hello selected capabilities | `native_api`, `session_pull` |

Native session captured in that run: `rovewire-6e03beb5556cdf68d493187d`
(JSONL `2026-12-07T14-43-10-020Z_rovewire-6e03beb5556cdf68d493187d.jsonl`).
Values are synthetic and regenerated each run.

## Files

- `run.sh` — WSL build + run wrapper.
- `run.mjs` — orchestrator (Gateway driver, adapter client, mock provider, real Pi).
- `../../docs/evidence/dsh2pi-toggle-summary.json` — sanitized evidence.
