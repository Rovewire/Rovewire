use std::io::{self, Write};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[cfg(feature = "node-core")]
use crate::core_service::BatchTicket;
use crate::{ErrorCode, GatewayError};

pub const ALPN: &[u8] = b"rovewire/gateway/1";
pub(crate) const MAX_HELLO_BYTES: usize = 16 * 1024;
pub(crate) const MAX_REQUEST_BYTES: usize = 64 * 1024;
pub(crate) const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "status", content = "body", rename_all = "snake_case")]
pub(crate) enum Reply<T> {
    Ok(T),
    Error(GatewayError),
}

impl<T> From<Result<T, GatewayError>> for Reply<T> {
    fn from(result: Result<T, GatewayError>) -> Self {
        match result {
            Ok(value) => Self::Ok(value),
            Err(error) => Self::Error(error),
        }
    }
}

impl<T> Reply<T> {
    pub(crate) fn into_result(self) -> Result<T, GatewayError> {
        match self {
            Self::Ok(value) => Ok(value),
            Self::Error(error) => Err(error),
        }
    }
}

pub(crate) struct EncodedReply {
    pub(crate) bytes: Vec<u8>,
    #[cfg(feature = "node-core")]
    pub(crate) batch: Option<BatchTicket>,
}

impl EncodedReply {
    pub(crate) fn plain(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            #[cfg(feature = "node-core")]
            batch: None,
        }
    }

    pub(crate) fn finish(
        self,
        finish: impl FnOnce() -> Result<(), GatewayError>,
    ) -> Result<(), GatewayError> {
        #[cfg(feature = "node-core")]
        if let Some(ticket) = self.batch {
            return ticket.finish(finish);
        }
        finish()
    }
}

struct LimitedBytes {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for LimitedBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.limit - self.bytes.len() {
            return Err(io::Error::other("frame exceeds byte limit"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(crate) fn encode(value: &impl Serialize, limit: usize) -> Result<Vec<u8>, GatewayError> {
    let mut output = LimitedBytes {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer(&mut output, value).map_err(|error| {
        if error.is_io() {
            frame_too_large()
        } else {
            GatewayError::unavailable()
        }
    })?;
    Ok(output.bytes)
}

pub(crate) async fn read_frame(
    reader: &mut (impl AsyncRead + Unpin),
    limit: usize,
) -> Result<Vec<u8>, GatewayError> {
    let mut length = [0; 4];
    reader
        .read_exact(&mut length)
        .await
        .map_err(|_| GatewayError::disconnected())?;
    let size = u32::from_be_bytes(length) as usize;
    if size > limit {
        return Err(frame_too_large());
    }
    let mut body = vec![0; size];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|_| GatewayError::disconnected())?;
    Ok(body)
}

pub(crate) async fn read_message<T: DeserializeOwned>(
    reader: &mut (impl AsyncRead + Unpin),
    limit: usize,
) -> Result<T, GatewayError> {
    read_checked(reader, limit, |_: &T| false).await
}
pub(crate) async fn read_checked<T: DeserializeOwned>(
    reader: &mut (impl AsyncRead + Unpin),
    limit: usize,
    strict: impl FnOnce(&T) -> bool,
) -> Result<T, GatewayError> {
    let body = read_frame(reader, limit).await?;
    let mut trailing = [0; 1];
    if reader
        .read(&mut trailing)
        .await
        .map_err(|_| GatewayError::disconnected())?
        != 0
    {
        return Err(GatewayError::new(
            ErrorCode::InvalidRequest,
            "trailing stream data",
        ));
    }
    let result = decode(&body)?;
    if strict(&result) && !rovewire_protocol::exchange::strict_json(&body) {
        return Err(GatewayError::new(
            ErrorCode::InvalidRequest,
            "invalid JSON structure",
        ));
    }
    Ok(result)
}
pub(crate) fn decode<T: DeserializeOwned>(body: &[u8]) -> Result<T, GatewayError> {
    let first = body.iter().find(|byte| !byte.is_ascii_whitespace());
    if first == Some(&b'{')
        && let Ok(value) = serde_json::from_slice(body)
    {
        return Ok(value);
    }
    Err(GatewayError::new(
        ErrorCode::InvalidRequest,
        "invalid JSON message",
    ))
}

pub(crate) async fn write_frame(
    writer: &mut (impl AsyncWrite + Unpin),
    body: &[u8],
) -> Result<(), GatewayError> {
    let length = u32::try_from(body.len()).map_err(|_| frame_too_large())?;
    writer
        .write_all(&length.to_be_bytes())
        .await
        .map_err(|_| GatewayError::disconnected())?;
    writer
        .write_all(body)
        .await
        .map_err(|_| GatewayError::disconnected())?;
    Ok(())
}

fn frame_too_large() -> GatewayError {
    GatewayError::new(ErrorCode::PayloadTooLarge, "frame exceeds byte limit")
}
