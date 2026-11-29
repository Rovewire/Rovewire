# 006. Protocol negotiation and adapter boundaries

Status — proposed. Two languages agree on the experimental hello vectors. Task receipt interoperability and external protocol mappings require separate evidence.

## Responsibility

A node advertises operations it can provide. Either authenticated peer can initiate an exchange. The hello declares the protocol revision, required features and optional features. Unknown required features reject the exchange. Accepted features describe what the peers can exchange. The executor still evaluates its local grant for each requested operation.

Keep host lifecycle, storage and user approval in the host adapter. Keep peer identity, request correlation, authorization decisions and recovery semantics explicit at the Rovewire boundary. A tool-only worker can implement this boundary directly. Requiring every worker to embed a specific agent harness would introduce a dependency even for a node offering a single fixed operation.

## Evidence

The [shared vectors](../../experiments/protocol-negotiation/vectors.json) cover revision mismatch, unknown requirements, optional features, duplicate names and malformed offers. The JavaScript adapter and Rust negotiator consume the same expectations. The [DSH host experiment](../../experiments/dsh-host-probe/index.js) demonstrates activation and disposal of a bounded native probe. Its capability exchange uses a separate experimental message format.

On the API 35 x86_64 emulator running DSH Mobile 0.15.0-preview-DEV-FAST (version code 85), the installed probe bundle started disabled with no inventory entry. Enabling it through the running engine's `pluginManager/setBundleEnabled` returned `applied`. The engine then listed one enabled probe with an active fiber. Disabling the bundle through the same interface returned `applied` and removed its inventory entry. This run covers plugin lifecycle and local peer exchange. Remote job recovery through the plugin remains open.

At `21b9af7`, a local worker returned `not_found` for an unknown request ID. The partner decoder preserved that outcome without assigning a task ID or exit code. On Android x86_64, the packaged decoder also accepted a matching requester frame in a separate Cordis context under the DSH application UID. In the running engine, installation and activation of the bundle returned `applied`, with one active fiber in inventory. Disabling it returned `applied` and left zero matching entries. Removal returned `restart-required`. The web and headless profiles contained no bundle reference in their package manifests or Cordis configuration, and neither retained the installed package directory. After a cold application restart, the authenticated engine inventory still contained zero matching entries. Remote receipt recovery through the running plugin remains unverified.

At `9e23ab5`, the Android x86_64 requester and a Linux worker on the same physical host exchanged negotiation frames through a separate allowlisted public relay. The requester received an explicit rejection for an unknown required feature, then negotiated `project.test` on a new connection. After the worker withheld the acceptance reply, the requester reconnected, negotiated the feature again and recovered exit code zero by Request ID. The worker matched the complete receipt and counted one child start across the run. The requester ran under the Android shell on an API 35 emulator.

At `ecf108d`, a DSH validation plugin on the x86_64 emulator submitted a fixed task through a remote self-hosted relay restricted to the requester and worker identities. The Linux worker exited the task with code 17 and disconnected before delivering its receipt. On reactivation, the plugin loaded the saved request binding from DSH storage and used the host credential to start a new requester process. The recovered task ID matched the worker's sole start record, the approved input digest matched the stored binding, and the decoder returned exit code 17. The emulator and worker shared a physical host and used relay-only connections. This run covers the validation plugin with the candidate recovery module. Physical cellular handover remains open.

## Qualification before acceptance

Specify how peer capabilities, request IDs, terminal receipts and artifact references map to A2A tasks and MCP tool calls. For each mapping, record unsupported semantics and the receiver's observable response. Exercise the same task through a CLI and a generic adapter, drop the acceptance reply, and compare the recovered receipt and artifact digest. Verify a missing required feature produces zero worker starts. Repeat the agreed partner subset in DSH. Independent client qualification requires an implementation using only the public specification and fixtures.
