use super::*;
use crate::store::{encode, validate_session_id};
use rovewire_protocol::session::INLINE_SUMMARY_MAX_BYTES;
use rusqlite::{OptionalExtension, params};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const MAX_DETAIL_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ToolCall {
    pub tool_call_id: String,
    pub name: String,
    pub operation: Option<String>,
    pub status: String,
    pub summary: Value,
    pub detail_ref: Option<String>,
}

impl ToolCall {
    pub fn from_entry(entry: &SessionLogEntry) -> Result<Option<Self>> {
        if entry.event_kind != "tool_call" {
            return Ok(None);
        }
        let call = Self::deserialize(&entry.payload)
            .map_err(|_| ReplicaError::Invalid("malformed tool call"))?;
        if call.tool_call_id.is_empty() || call.name.is_empty() || call.status.is_empty() {
            return Err(ReplicaError::Invalid(
                "missing tool call identity, name or status",
            ));
        }
        if encode(&call.summary)?.len() > INLINE_SUMMARY_MAX_BYTES {
            return Err(ReplicaError::Invalid(
                "tool call summary exceeds its byte limit",
            ));
        }
        Ok(Some(call))
    }

    /// Display this string literally in a text widget or text node.
    pub fn summary_text(&self) -> String {
        match &self.summary {
            Value::String(text) => text.clone(),
            value => value.to_string(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct DetailRef {
    pub id: String,
    /// Optional SHA-256 pin obtained from authenticated metadata.
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetailPayload {
    pub bytes: Vec<u8>,
    /// The digest advertised by the authenticated source, if present.
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DetailView {
    Verified(Vec<u8>),
    ReconnectRequired,
}

impl DetailView {
    pub fn message(&self) -> Option<&'static str> {
        match self {
            Self::Verified(_) => None,
            Self::ReconnectRequired => Some("reconnect required"),
        }
    }
}

pub(super) fn is_sha256(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn verify(bytes: &[u8], digest: &str) -> Result<()> {
    if bytes.len() > MAX_DETAIL_BYTES
        || !is_sha256(digest)
        || hex::encode(Sha256::digest(bytes)) != digest
    {
        return Err(ReplicaError::DetailIntegrity);
    }
    Ok(())
}

impl Replica {
    /// Read cache first. An absent source, or an offline response on a cache
    /// miss, leaves the Session Log available and yields ReconnectRequired.
    pub fn detail(
        &self,
        session_id: &str,
        reference: &DetailRef,
        source: Option<&mut dyn SyncSource>,
    ) -> Result<DetailView> {
        validate_session_id(session_id)?;
        if reference.id.is_empty() || reference.id.len() > 256 {
            return Err(ReplicaError::Invalid("invalid detail reference"));
        }
        if reference
            .sha256
            .as_deref()
            .is_some_and(|digest| !is_sha256(digest))
        {
            return Err(ReplicaError::DetailIntegrity);
        }
        match self.cached_detail(session_id, reference) {
            Ok(Some(bytes)) => return Ok(DetailView::Verified(bytes)),
            Ok(None) => {}
            Err(ReplicaError::DetailIntegrity) if source.is_some() => {}
            Err(error) => return Err(error),
        }
        let Some(source) = source else {
            return Ok(DetailView::ReconnectRequired);
        };

        let _flight = self.start_flight(session_id)?;
        let corrupt = match self.cached_detail(session_id, reference) {
            Ok(Some(bytes)) => return Ok(DetailView::Verified(bytes)),
            Ok(None) => false,
            Err(ReplicaError::DetailIntegrity) => true,
            Err(error) => return Err(error),
        };
        let payload = match source.get_detail(session_id, &reference.id) {
            Ok(payload) => payload,
            Err(SourceError::Offline) if corrupt => return Err(ReplicaError::DetailIntegrity),
            Err(SourceError::Offline) => return Ok(DetailView::ReconnectRequired),
            Err(error) => return Err(error.into()),
        };
        if let (Some(expected), Some(advertised)) = (&reference.sha256, &payload.sha256)
            && expected != advertised
        {
            return Err(ReplicaError::DetailIntegrity);
        }
        let digest = reference
            .sha256
            .as_deref()
            .or(payload.sha256.as_deref())
            .ok_or(ReplicaError::DetailIntegrity)?;
        verify(&payload.bytes, digest)?;
        self.db()?.execute(
            "INSERT INTO details VALUES (?, ?, ?, ?)
             ON CONFLICT DO UPDATE SET content = excluded.content",
            params![session_id, reference.id, digest, payload.bytes],
        )?;
        Ok(DetailView::Verified(payload.bytes))
    }

    fn cached_detail(&self, session_id: &str, reference: &DetailRef) -> Result<Option<Vec<u8>>> {
        let cached: Option<(String, Vec<u8>)> = self
            .db()?
            .query_row(
                "SELECT digest, content FROM details
             WHERE session_id = ?1 AND detail_ref = ?2 AND (?3 IS NULL OR digest = ?3)
             ORDER BY rowid DESC LIMIT 1",
                params![session_id, reference.id, reference.sha256],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        cached
            .map(|(digest, bytes)| {
                verify(&bytes, &digest)?;
                Ok(bytes)
            })
            .transpose()
    }
}
