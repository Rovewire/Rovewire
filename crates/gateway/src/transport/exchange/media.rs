//! Binding-scoped media admission shared by the two local delivery paths.
use super::*;
use crate::attachments::{materialize, validate_image};
use rovewire_core::host::AttemptAttachment;
use serde_json::Map;
use std::path::PathBuf;

pub(super) const MAX_BATCHES: usize = 2;
const MAX_PARTS: usize = 8;
const MAX_TRANSFER: u64 = 8 * 1024 * 1024;
const MAX_TOTAL: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Batch {
    pub files: Vec<AttemptAttachment>,
    pub resources: Map<String, Value>,
    // Keep the slot through native dispatch, including the expanded local frame.
    pub slot: Option<OwnedSemaphorePermit>,
}

fn check_kind(profile: &Value, kind: &str, executor: bool) -> R<()> {
    if !includes(&profile["content"], kind)
        || !includes(&profile["operations"]["resource.begin"]["kinds"], kind)
        || !(kind == "image" || executor && kind == "file")
    {
        return Err("unsupported_semantics");
    }
    if profile["limits"]["transfer_count"].as_u64().unwrap_or(0) == 0
        || ["resource.begin", "resource.write", "resource.finish"]
            .iter()
            .any(|op| !enabled(profile, op))
    {
        return Err("unsupported_capability");
    }
    Ok(())
}

fn check_type(kind: &str, mime: &str) -> R<()> {
    match (kind, mime) {
        ("image", "image/png" | "image/jpeg" | "image/gif" | "image/webp")
        | ("file", "application/octet-stream") => Ok(()),
        _ => Err("unsupported_semantics"),
    }
}

fn check_size(profile: &Value, bytes: u64) -> R<()> {
    let limit = profile["limits"]["transfer_bytes"]
        .as_u64()
        .unwrap_or(0)
        .min(MAX_TRANSFER);
    if bytes > limit || limit == 0 {
        return Err("payload_too_large");
    }
    Ok(())
}

pub(super) fn check_begin(profile: &Value, body: &Value, executor: bool) -> R<()> {
    let kind = s(body, "kind");
    check_kind(profile, &kind, executor)?;
    check_type(&kind, &s(body, "media_type"))?;
    check_size(profile, decimal(&body["bytes"]).ok_or("invalid_request")?)
}

struct Part {
    id: String,
    meta: Value,
    bytes: Vec<u8>,
}

impl Batch {
    fn prepare(parts: Vec<Part>, root: Option<PathBuf>, slot: OwnedSemaphorePermit) -> R<Self> {
        // Decode every image before writing even the first executor file.
        for part in &parts {
            if part.meta["kind"] == "image" {
                validate_image(&s(&part.meta, "media_type"), &part.bytes).map_err(code)?;
            }
        }
        let mut batch = Self {
            slot: Some(slot),
            ..Self::default()
        };
        for Part { id, meta, bytes } in parts {
            let media_type = s(&meta, "media_type");
            if let Some(root) = &root {
                batch.files.push(AttemptAttachment {
                    path: materialize(root, &bytes)?,
                    sha256: s(&meta, "sha256"),
                    bytes: bytes.len() as u64,
                    media_type,
                    name: meta["name"].as_str().unwrap_or("attachment").into(),
                });
            } else {
                let mut resource = json!({"media_type":media_type});
                resource["data"] = Value::String(STANDARD.encode(bytes));
                batch.resources.insert(id, resource);
            }
        }
        Ok(batch)
    }
}

impl Route<'_> {
    pub(super) async fn prepare_media(
        &self,
        x: &Exchange,
        b: &Binding,
        profile: &Value,
        conn: &LocalConnection,
    ) -> R<Batch> {
        let items: Vec<_> = x.body["content"]
            .as_array()
            .ok_or("invalid_request")?
            .iter()
            .filter(|part| part["type"] != "text")
            .collect();
        if items.is_empty() {
            return Ok(Batch::default());
        }
        if items.len() > MAX_PARTS {
            return Err("payload_too_large");
        }
        let root = match conn {
            LocalConnection::Executor(rt) => {
                if x.body["mode"] != "start" {
                    return Err("unsupported_semantics");
                }
                Some(rt.settings().data_dir().to_owned())
            }
            LocalConnection::Framed(_) => None,
        };
        let mut files = false;
        for part in &items {
            let kind = s(part, "type");
            check_kind(profile, &kind, root.is_some())?;
            if files && kind == "image" {
                return Err("unsupported_semantics");
            }
            files |= kind == "file";
        }
        let slot = self
            .rt
            .media_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| "backpressure")?;
        let mut parts = Vec::with_capacity(items.len());
        let mut total = 0;
        for part in items {
            let (owner, binding, key) = (
                self.link.requester.clone(),
                b.clone(),
                s(part, "resource_id"),
            );
            let (meta, bytes) = self.rt.db(move |j| j.blob(&owner, &binding, &key)).await?;
            if part["type"] != meta["kind"] {
                return Err("unsupported_semantics");
            }
            check_type(&s(&meta, "kind"), &s(&meta, "media_type"))?;
            check_size(profile, bytes.len() as u64)?;
            total += bytes.len();
            if total > MAX_TOTAL {
                return Err("payload_too_large");
            }
            // Exchange::validate has already checked uniqueness across text and media IDs.
            parts.push(Part {
                id: s(part, "id"),
                meta,
                bytes,
            });
        }
        tokio::task::spawn_blocking(move || Batch::prepare(parts, root, slot))
            .await
            .map_err(|_| "gateway_unavailable")?
    }
}
