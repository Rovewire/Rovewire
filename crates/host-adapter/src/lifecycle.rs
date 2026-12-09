//! `adapter_lifecycle_v1`: the local Gateway-to-adapter lifecycle contract.
//!
//! This module carries the canonical frame encoding used by the Gateway and by
//! every adapter that implements the contract. A lifecycle frame is
//! informational: it never authenticates either side and never carries a
//! prompt, attempt, or other execution payload.

use std::io::{self, Read, Write};

use serde::{Deserialize, Serialize};

/// The contract name carried on every lifecycle frame.
pub const ADAPTER_LIFECYCLE_V1: &str = "adapter_lifecycle_v1";

/// Upper bound for one lifecycle frame. The contract is intentionally small so
/// an adapter can drain and ignore it without allocating unbounded memory.
pub const MAX_LIFECYCLE_FRAME_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GatewayLifecycleEvent {
    /// The Gateway is shutting down normally. It is sent before the Gateway
    /// closes its adapter-facing connections.
    GatewayStopped,
    /// The Gateway finished starting and is ready to serve. An adapter that
    /// receives this clears cached Gateway connection state and re-runs its own
    /// handshake; the notification itself is not an authentication result.
    GatewayRecovered,
}

impl GatewayLifecycleEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GatewayStopped => "gateway_stopped",
            Self::GatewayRecovered => "gateway_recovered",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdapterLifecycleMessage {
    pub version: String,
    pub event: GatewayLifecycleEvent,
    pub gateway_instance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_endpoint: Option<String>,
    pub sent_at_unix_ms: u64,
}

impl AdapterLifecycleMessage {
    pub fn new(
        event: GatewayLifecycleEvent,
        gateway_instance: impl Into<String>,
        gateway_endpoint: Option<String>,
        sent_at_unix_ms: u64,
    ) -> Self {
        Self {
            version: ADAPTER_LIFECYCLE_V1.into(),
            event,
            gateway_instance: gateway_instance.into(),
            gateway_endpoint,
            sent_at_unix_ms,
        }
    }

    /// Decode a frame body. Returns `None` for a well-formed JSON frame that is
    /// not this contract (an old adapter sees exactly this case).
    pub fn decode(body: &[u8]) -> Option<Self> {
        let message: Self = serde_json::from_slice(body).ok()?;
        (message.version == ADAPTER_LIFECYCLE_V1).then_some(message)
    }
}

/// One local transport frame: the existing 64-hex adapter credential, the
/// Gateway endpoint identity, and one lifecycle message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdapterLifecycleFrame {
    pub token: String,
    pub peer: String,
    pub lifecycle: AdapterLifecycleMessage,
}

impl AdapterLifecycleFrame {
    pub fn new(
        token: impl Into<String>,
        peer: impl Into<String>,
        lifecycle: AdapterLifecycleMessage,
    ) -> Self {
        Self {
            token: token.into(),
            peer: peer.into(),
            lifecycle,
        }
    }

    /// Encode this frame as one 4-byte big-endian length-prefixed local frame.
    pub fn encode(&self) -> io::Result<Vec<u8>> {
        let body = serde_json::to_vec(self).map_err(io::Error::other)?;
        if body.is_empty() || body.len() > MAX_LIFECYCLE_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "lifecycle frame exceeds the byte limit",
            ));
        }
        let mut frame = Vec::with_capacity(4 + body.len());
        frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
        frame.extend_from_slice(&body);
        Ok(frame)
    }

    pub fn write_to(&self, writer: &mut impl Write) -> io::Result<()> {
        writer.write_all(&self.encode()?)
    }

    /// Decode a frame body that has already had its 4-byte header removed.
    /// This is what an adapter uses after reading its own length prefix.
    pub fn decode_body(body: &[u8]) -> Option<Self> {
        decode_frame(body)
    }

    /// Read one length-prefixed frame and decode it as a lifecycle frame.
    /// `Ok(None)` means the peer answered with a frame that does not implement
    /// this contract; callers must treat that as "unsupported", never as an
    /// authentication failure or a protocol error.
    pub fn read_from(reader: &mut impl Read) -> io::Result<Option<Self>> {
        let mut header = [0; 4];
        reader.read_exact(&mut header)?;
        let size = u32::from_be_bytes(header) as usize;
        if size == 0 || size > MAX_LIFECYCLE_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "lifecycle frame exceeds the byte limit",
            ));
        }
        let mut body = vec![0; size];
        reader.read_exact(&mut body)?;
        Ok(decode_frame(&body))
    }
}

fn decode_frame(body: &[u8]) -> Option<AdapterLifecycleFrame> {
    let frame: AdapterLifecycleFrame = serde_json::from_slice(body).ok()?;
    (frame.lifecycle.version == ADAPTER_LIFECYCLE_V1).then_some(frame)
}

/// Adapter acknowledgement for one lifecycle frame. A listener that does not
/// implement the contract answers with an ordinary local RPC error or closes
/// the connection; both are "unsupported" to the Gateway.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdapterLifecycleAck {
    pub ok: bool,
    pub version: String,
    pub event: GatewayLifecycleEvent,
    /// True when the adapter cleared its cached Gateway state and will perform
    /// its own handshake on the next authenticated exchange.
    pub rehandshake: bool,
}

impl AdapterLifecycleAck {
    pub fn accepted(event: GatewayLifecycleEvent) -> Self {
        Self {
            ok: true,
            version: ADAPTER_LIFECYCLE_V1.into(),
            event,
            rehandshake: true,
        }
    }

    pub fn encode(&self) -> io::Result<Vec<u8>> {
        let body = serde_json::to_vec(self).map_err(io::Error::other)?;
        if body.is_empty() || body.len() > MAX_LIFECYCLE_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "lifecycle ack exceeds the byte limit",
            ));
        }
        let mut frame = Vec::with_capacity(4 + body.len());
        frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
        frame.extend_from_slice(&body);
        Ok(frame)
    }

    pub fn write_to(&self, writer: &mut impl Write) -> io::Result<()> {
        writer.write_all(&self.encode()?)
    }

    pub fn read_from(reader: &mut impl Read) -> io::Result<Option<Self>> {
        let mut header = [0; 4];
        reader.read_exact(&mut header)?;
        let size = u32::from_be_bytes(header) as usize;
        if size == 0 || size > MAX_LIFECYCLE_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "lifecycle ack exceeds the byte limit",
            ));
        }
        let mut body = vec![0; size];
        reader.read_exact(&mut body)?;
        let ack: Self = match serde_json::from_slice(&body) {
            Ok(ack) => ack,
            Err(_) => return Ok(None),
        };
        Ok((ack.version == ADAPTER_LIFECYCLE_V1).then_some(ack))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lifecycle_frames_round_trip_and_carry_both_events() {
        for event in [
            GatewayLifecycleEvent::GatewayStopped,
            GatewayLifecycleEvent::GatewayRecovered,
        ] {
            let frame = AdapterLifecycleFrame::new(
                "a".repeat(64),
                "gateway-peer",
                AdapterLifecycleMessage::new(
                    event,
                    "gateway-1",
                    Some("endpoint-1".into()),
                    1_700_000_000_000,
                ),
            );
            let mut bytes = Vec::new();
            frame.write_to(&mut bytes).unwrap();
            let decoded = AdapterLifecycleFrame::read_from(&mut bytes.as_slice())
                .unwrap()
                .unwrap();
            assert_eq!(decoded, frame);
            assert_eq!(decoded.lifecycle.event.as_str(), event.as_str());
        }
    }

    #[test]
    fn old_adapter_frames_are_not_mistaken_for_lifecycle_frames() {
        let rpc = serde_json::to_vec(&serde_json::json!({
            "token": "a".repeat(64),
            "peer": "peer",
            "request": {"op": "describe"}
        }))
        .unwrap();
        assert_eq!(decode_frame(&rpc), None);

        let other_contract = serde_json::to_vec(&serde_json::json!({
            "token": "a".repeat(64),
            "peer": "peer",
            "lifecycle": {
                "version": "something_else_v1",
                "event": "gateway_recovered",
                "gateway_instance": "gateway-1",
                "sent_at_unix_ms": 1
            }
        }))
        .unwrap();
        assert_eq!(decode_frame(&other_contract), None);
    }

    #[test]
    fn acknowledgements_are_not_authentication_tokens() {
        let ack = AdapterLifecycleAck::accepted(GatewayLifecycleEvent::GatewayRecovered);
        let mut bytes = Vec::new();
        ack.write_to(&mut bytes).unwrap();
        let decoded = AdapterLifecycleAck::read_from(&mut bytes.as_slice())
            .unwrap()
            .unwrap();
        assert_eq!(decoded, ack);
        assert!(decoded.rehandshake);
    }
}
