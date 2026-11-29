# Experimental hello protocol, revision 1

Two authenticated peers use a hello to agree on feature names. A successful hello grants no execution permission. The standalone QUIC negotiation fixture uses the ALPN identifier `rovewire/experiments/negotiation/1`.

## Framing

Open a bidirectional stream and send a four-byte unsigned big-endian length followed by exactly that many bytes of UTF-8 JSON. Finish the sending side before waiting for a reply. Count encoded bytes, including JSON whitespace. The maximum hello payload is 16,384 bytes, excluding the prefix.

A truncated prefix, truncated body, oversized length or trailing byte ends the exchange without a decision frame. A complete frame containing invalid JSON or an invalid hello receives a framed `["invalid_hello"]` response. Replies use the same length prefix. A peer can open another stream on the same connection after rejection.

## Receiver decisions

Evaluate these rules in order. Revision and feature names must contain only Unicode scalar values. An unpaired surrogate escape in either field yields `["invalid_hello"]`. Compare valid names by scalar sequence, preserving case and normalization differences.

1. Require a JSON object with one occurrence each of `revision`, `required` and `optional`. Ignore additional fields. The revision must be a nonempty string. Both feature lists must be arrays of nonempty strings. A feature may occur only once across both arrays. Return `["invalid_hello"]` for a violation.
2. If the revision differs from `"1"`, return `["unsupported_revision"]`.
3. If any required feature is unavailable, return `["unsupported_feature", name]` for the first such feature in request order.
4. Otherwise return `["accepted", names]`. List all required features followed by the supported optional features, preserving the sender's order within each list.

For example, a receiver supporting `query` and `receipt` answers
`{"revision":"1","required":["query"],"optional":["future","receipt"]}`
with `["accepted",["query","receipt"]]`.

The [shared vectors](fixtures/vectors.json) and [Unicode cases](fixtures/unicode-offers.json) supply the input object, receiver feature set and expected decision. To check a built executable at the byte-stream boundary, set `ROVEWIRE_NEGOTIATOR` to its path and run `node --test experiments/protocol-negotiation/wire.test.mjs` from the repository root.
