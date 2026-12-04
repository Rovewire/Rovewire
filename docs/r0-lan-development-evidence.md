# R0 cross-device LAN development evidence (superseded)

**Status: superseded development evidence, not valid R0-LAN acceptance.**

This note records an interrupted development run on branch
`test/cross-device-lan-qualification`. The candidate under test mixed the
baseline `main` (`8278c1a`) with uncommitted, still-unverified fixture edits.
Every pass below was observed on that superseded candidate and must not be cited
as evidence for `main` or any later revision. All scenarios require a complete
rerun on the repaired candidate.

## Topology (addresses redacted)

- Requester: physical phone, vivo V2425A, Android 17 (API 37), arm64-v8a, on the
  same /24 WLAN as the workstation, attached over USB ADB.
- Worker and private relay: WSL2 Ubuntu (Linux 6.18) on a Windows 10.0.26300
  x86_64 workstation, iroh-relay 1.5.0 with a private CA, relay-only endpoints.
- Direct runs: the worker dialed the phone's WLAN UDP address with no tunnel.
- Relay runs: the phone leg crossed an ADB reverse tunnel and a loopback TCP
  forwarder to the NAT-mode WSL relay; the worker dialed the relay directly.
  This is a harness leg, not a pure-LAN phone path, and it is not any form of
  WAN or physical Wi-Fi/cellular handover evidence.

Reproduction entry point: `experiments/peer-connectivity/tests/physical_lan.py`
(requires `ROVEWIRE_ADB_SERIAL` and `ROVEWIRE_PHONE_LAN_IP`; worker and relay
paths are WSL paths).

## Observed results on the superseded candidate

| Scenario | Result |
| --- | --- |
| Direct LAN, exit 0 fixture (pairing, negotiation, same-ID retry, reconnect lookup, one start) | pass (superseded) |
| Direct LAN, exit 17 fixture | pass (superseded) |
| Forced private relay, lost acceptance reply then recovery by original identity and Request ID, exit 0 and exit 17 | pass (superseded) |
| Relay event cursor replay (cursor 2 to 3, zero gaps/duplicates, one start) | pass once (superseded) |
| Worker restart lookup, same-input retry, conflicting retry, unauthorized submission | fail (harness defects) |
| 4 MiB report resume and digest publication | fail (harness defect, submission step was missing) |
| Corrupted report must not publish | untested |
| Cross-WAN direct or relay | untested |
| Physical Wi-Fi/cellular handover | untested |

## Defects found in this development harness (not proven protocol defects)

1. The first `serve-restart` accept loop wrapped admission in a 100 ms poll
   timeout. Cancelling an in-flight admission dropped live recovery connections,
   producing requester-side `connection lost` and `relay dial timed out`
   retries. Minimal reproduction: run `physical_lan.py --scenarios relay` on the
   superseded candidate and watch the restarted worker time out while a control
   lookup from the WSL host also fails. Impact: all restart-session checks.
2. The report scenario initially omitted the submission whose acceptance reply
   is lost, so `serve-report` never saw a task and the worker store had no
   `tasks` table. Impact: report resume and corrupt-report scenarios.
3. The stream controller initially ignored the requester's gate/go handshake
   files, so the requester aborted with `controller never armed the outage`.
   Impact: event cursor replay until the handshake was added.

Because these defects sit inside the qualification harness itself, no result
from this run may be promoted to acceptance evidence.

## Resource cleanup

All probe processes, the private relay, ADB reverse tunnels, the on-device probe
directory, temporary workspaces and scratch scripts created for this run were
removed. No other agent's processes, devices or resources were touched.
