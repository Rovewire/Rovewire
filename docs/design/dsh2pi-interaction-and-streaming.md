# Interactive Pi Sessions in DSH

> Superseded for session integration on 2026-12-18. Use [the R3 handshake and file service](host-session-r3.md) and [local launch instructions](../../scripts/local-agents/README.md). Earlier negotiation, session methods, feature switches and acceptance examples below have no runtime support.

<details><summary>Historical design record</summary>

**Status: implemented in the R1 integration branches.** The DSH requester,
Rovewire Gateway, and Pi connector implement optimistic send with real-time
thinking, a separate verified attachment channel with an admission barrier,
and host-backed slash commands and `@` references.

The seven base Native API operations retain their request shapes. The
[host-session contract](dsh2pi-host-session-wiring.md) describes the Pi binding,
the additive input-discovery operation, and `host_attachments_v1`.

## Send and live rendering

The DSH requester renders the local user message and running state as soon as
the user sends. The Gateway acknowledges admission before host execution
settles. The requester uses the original request ID to recover a lost reply
and reconciles the optimistic row against durable history.

Authorized session readers receive thinking, text, and tool state during the
turn through the existing `host_live` path. Frames are transient. Durable
messages and tool results are recovered by cursor after reconnect. The
requester replaces the live draft with the settled result and drops late
frames for that turn.

## Attachment channel and admission barrier

The DSH requester uploads bytes before sending the turn. It uses
`host_attachment_chunk` with a session ID, descriptor, and byte offset. The
descriptor contains the SHA-256, byte length, media type, and display name.
Chunks use the separate upload operation, so bytes stay out of the turn
prompt and canonical event log. The Gateway scopes staging to the requesting
peer and bound session. It checks the continue grant and acknowledges each
contiguous write. Repeating a chunk after a lost acknowledgement requires the
same bytes at the same offset.

At the final chunk the Gateway validates length, SHA-256, and declared image
format before publishing the file locally. A turn with attachments uses
`host_submit_attached` with the same receipt semantics as a plain submit. The
Gateway resolves and verifies all listed files before admission. A missing,
incomplete, or invalid file rejects that submission before a Pi turn starts.
A separate plain turn remains possible after a failed upload. The ordered
attachment manifest is part of the request fingerprint.

The Gateway and Pi connector share the configured host data directory. The
connector verifies the staged files before handing them to Pi. Images are
passed as native Pi image inputs. Other files are made accessible to the host
runtime through the staged content. The current limits are eight files per
turn, 8 MiB per file, and 16 MiB per turn. The Gateway expires incomplete
files on a later upload after an hour. See the
[attachment wire details](dsh2pi-host-session-wiring.md#pi-attachment-channel).

## Remote slash commands and references

The plugin queries `host_input_candidates` on a bound Pi session for the
`command`, `file`, or `session` input kind. The Gateway and connector recheck
the writable binding. The connector queries the Pi command catalog and
returns eligible workspace-relative file and native session identifiers.

The plugin sends a selected slash command with its arguments through the
bound session's submit path. A handled Pi command returns the host's
notification as turn output. A selected file or conversation is encoded as
a typed reference marker in the prompt. The Pi connector resolves those
markers to bounded snapshots on the host and projects readable references
in the DSH history. Unknown slash names and invalid reference markers fail
at the connector. The requester uses Pi's candidates for the remote session.

## Qualification

All three strict automated real-chain scenarios passed against the integration
candidate. The suite drives the DSH requester, Rust Gateway, Pi connector,
and isolated Pi 1.8.0 runtime in WSL with a local deterministic model endpoint.
Browser manual acceptance on a real device and the 0.0.2 release follow
integration. See the
[DSH acceptance record](https://github.com/Rovewire/dsh-Rovewire/blob/main/docs/dsh2pi-real-chain-acceptance.md).

</details>
