use serde::{Deserialize, Serialize};

pub const HOST_ATTACHMENTS_V1: &str = "host_attachments_v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentRef {
    pub sha256: String,
    pub bytes: u64,
    pub media_type: String,
    pub name: String,
}

#[cfg(feature = "node-core")]
mod store {
    use super::AttachmentRef;
    use crate::{ErrorCode, GatewayError};
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use image::{ImageFormat, ImageReader, Limits};
    use rovewire_core::canonical::sha256_hex;
    use rovewire_core::host::AttemptAttachment;
    use std::fs::{self, File, OpenOptions};
    use std::io::{Cursor, Read, Seek, SeekFrom, Write};
    use std::path::{Path, PathBuf};

    const CHUNK_BYTES: usize = 16 * 1024;
    const FILE_BYTES: u64 = 8 * 1024 * 1024;
    const STORE_BYTES: u64 = 256 * 1024 * 1024;
    const STORE_FILES: usize = 4096;
    const PARTIAL_LIFETIME: std::time::Duration = std::time::Duration::from_secs(3600);

    fn invalid(message: &'static str) -> GatewayError {
        GatewayError::new(ErrorCode::InvalidRequest, message)
    }

    fn storage(_: std::io::Error) -> GatewayError {
        GatewayError::new(
            ErrorCode::ExecutionFailed,
            "attachment storage operation failed",
        )
    }

    fn paths(
        root: &Path,
        peer: &str,
        session: &str,
        item: &AttachmentRef,
    ) -> Result<(PathBuf, PathBuf), GatewayError> {
        if item.sha256.len() != 64
            || !item
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !(1..=FILE_BYTES).contains(&item.bytes)
            || item.name.len() > 240
            || item.name.is_empty()
            || item
                .name
                .chars()
                .any(|c| c.is_control() || matches!(c, '/' | '\\'))
        {
            return Err(invalid("invalid attachment reference"));
        }
        let extension = match item.media_type.as_str() {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "application/octet-stream" => "bin",
            _ => return Err(invalid("unsupported attachment media type")),
        };
        let scope = sha256_hex(format!("{peer}\n{session}").as_bytes());
        let key = format!("{scope}-{}-{}-{extension}", item.sha256, item.bytes);
        let dir = root.join("turn-attachments");
        Ok((
            dir.join(format!("{key}.partial")),
            dir.join(format!("{key}.{extension}")),
        ))
    }

    fn verify(path: &Path, item: &AttachmentRef) -> Result<Vec<u8>, GatewayError> {
        let file = File::open(path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                invalid("attachment upload is incomplete or expired")
            } else {
                storage(error)
            }
        })?;
        let mut data = Vec::new();
        file.take(item.bytes + 1)
            .read_to_end(&mut data)
            .map_err(storage)?;
        if data.len() as u64 != item.bytes || sha256_hex(&data) != item.sha256 {
            return Err(invalid(
                "attachment content failed size or digest validation",
            ));
        }
        Ok(data)
    }

    pub(crate) fn validate_image(media_type: &str, data: &[u8]) -> Result<(), GatewayError> {
        let format = match media_type {
            "image/png" => ImageFormat::Png,
            "image/jpeg" => ImageFormat::Jpeg,
            "image/gif" => ImageFormat::Gif,
            "image/webp" => ImageFormat::WebP,
            _ => return Ok(()),
        };
        let mut reader = ImageReader::with_format(Cursor::new(data), format);
        let mut limits = Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(128 * 1024 * 1024);
        reader.limits(limits);
        reader
            .decode()
            .map_err(|_| invalid("attachment image is invalid or exceeds 4096 pixels per side"))?;
        Ok(())
    }

    // The Gateway Core worker serializes writes. Each offset can be repeated
    // after a lost acknowledgement, including the chunk that commits the file.
    pub(crate) fn put(
        root: &Path,
        peer: &str,
        session: &str,
        item: &AttachmentRef,
        offset: u64,
        encoded: &str,
    ) -> Result<u64, GatewayError> {
        let (partial, ready) = paths(root, peer, session, item)?;
        let chunk = STANDARD
            .decode(encoded)
            .map_err(|_| invalid("invalid attachment encoding"))?;
        if chunk.is_empty()
            || chunk.len() > CHUNK_BYTES
            || offset
                .checked_add(chunk.len() as u64)
                .is_none_or(|end| end > item.bytes)
        {
            return Err(invalid("attachment chunk exceeds bounds"));
        }
        if ready.is_file() {
            let mut existing = File::open(&ready).map_err(storage)?;
            return check_chunk(&mut existing, offset, &chunk, item.bytes);
        }
        let dir = partial.parent().expect("attachment store directory");
        fs::create_dir_all(dir).map_err(storage)?;
        let mut total = 0u64;
        let mut count = 0usize;
        for entry in fs::read_dir(dir).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            let meta = entry.metadata().map_err(storage)?;
            if entry.path().extension().is_some_and(|ext| ext == "partial")
                && meta
                    .modified()
                    .ok()
                    .and_then(|time| time.elapsed().ok())
                    .is_some_and(|age| age >= PARTIAL_LIFETIME)
            {
                fs::remove_file(entry.path()).map_err(storage)?;
                continue;
            }
            total = total.saturating_add(meta.len());
            count += 1;
        }
        if !partial.exists() && (offset != 0 || count >= STORE_FILES) {
            return Err(invalid("attachment upload expired or storage is full"));
        }
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&partial)
            .map_err(storage)?;
        let size = file.metadata().map_err(storage)?.len();
        let end = offset + chunk.len() as u64;
        if offset > size {
            return Err(invalid("attachment chunks must be contiguous"));
        }
        let overlap = (size - offset).min(chunk.len() as u64) as usize;
        if overlap > 0 {
            check_chunk(&mut file, offset, &chunk[..overlap], size)?;
        }
        if end > size {
            if total.saturating_add(end - size) > STORE_BYTES {
                return Err(invalid("attachment storage is full"));
            }
            file.seek(SeekFrom::End(0)).map_err(storage)?;
            file.write_all(&chunk[overlap..]).map_err(storage)?;
            file.sync_data().map_err(storage)?;
        }
        if end == item.bytes {
            drop(file);
            if let Err(error) =
                verify(&partial, item).and_then(|data| validate_image(&item.media_type, &data))
            {
                fs::remove_file(&partial).map_err(storage)?;
                return Err(error);
            }
            fs::rename(partial, ready).map_err(storage)?;
        }
        Ok(end)
    }

    fn check_chunk(
        file: &mut File,
        offset: u64,
        chunk: &[u8],
        size: u64,
    ) -> Result<u64, GatewayError> {
        let end = offset + chunk.len() as u64;
        if end > size {
            return Err(invalid("attachment chunk exceeds stored file"));
        }
        file.seek(SeekFrom::Start(offset)).map_err(storage)?;
        let mut existing = vec![0; chunk.len()];
        file.read_exact(&mut existing).map_err(storage)?;
        if existing != chunk {
            return Err(invalid(
                "attachment retry content differs from stored bytes",
            ));
        }
        Ok(end)
    }

    pub(crate) fn resolve(
        root: &Path,
        peer: &str,
        session: &str,
        items: &[AttachmentRef],
    ) -> Result<Vec<AttemptAttachment>, GatewayError> {
        if items.is_empty()
            || items.len() > 8
            || items
                .iter()
                .fold(0u64, |sum, item| sum.saturating_add(item.bytes))
                > 16 * 1024 * 1024
        {
            return Err(invalid("attachment count or total size exceeds bounds"));
        }
        items
            .iter()
            .map(|item| {
                let (_, ready) = paths(root, peer, session, item)?;
                verify(&ready, item)?;
                Ok(AttemptAttachment {
                    path: ready,
                    sha256: item.sha256.clone(),
                    bytes: item.bytes,
                    media_type: item.media_type.clone(),
                    name: item.name.clone(),
                })
            })
            .collect()
    }
}

#[cfg(feature = "node-core")]
pub(crate) use store::{put, resolve, validate_image};

#[cfg(all(feature = "node-core", test))]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use rovewire_core::canonical::sha256_hex;

    #[test]
    fn rejects_mislabeled_images_and_resolves_ready_content_only_in_its_scope() {
        let root = tempfile::tempdir().unwrap();
        let data = b"attachment";
        let mut item = AttachmentRef {
            sha256: sha256_hex(data),
            bytes: data.len() as u64,
            media_type: "image/png".into(),
            name: "image.png".into(),
        };
        let chunk = STANDARD.encode(data);
        assert!(put(root.path(), "peer", "session", &item, 0, &chunk).is_err());
        assert!(resolve(root.path(), "peer", "session", &[item.clone()]).is_err());
        item.media_type = "application/octet-stream".into();
        assert_eq!(
            put(root.path(), "peer", "session", &item, 0, &chunk).unwrap(),
            item.bytes
        );
        assert!(resolve(root.path(), "other", "session", &[item.clone()]).is_err());
        assert!(resolve(root.path(), "peer", "other", &[item.clone()]).is_err());
        let verified = resolve(root.path(), "peer", "session", &[item]).unwrap();
        assert_eq!(std::fs::read(&verified[0].path).unwrap(), data);
    }

    #[test]
    fn publishes_a_decodable_png_and_refuses_a_truncated_png_with_a_matching_digest() {
        let root = tempfile::tempdir().unwrap();
        let image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwqLgEAAJWAXtCQbGjAAAAAElFTkSuQmCC";
        let png = STANDARD.decode(image).unwrap();
        let manifest = |data: &[u8]| AttachmentRef {
            sha256: sha256_hex(data),
            bytes: data.len() as u64,
            media_type: "image/png".into(),
            name: "pixel.png".into(),
        };
        let valid = manifest(&png);
        assert_eq!(put(root.path(), "peer", "session", &valid, 0, image).unwrap(), valid.bytes);
        assert!(resolve(root.path(), "peer", "session", &[valid]).is_ok());
        let truncated = &png[..32];
        let invalid = manifest(truncated);
        assert!(put(root.path(), "peer", "session", &invalid, 0, &STANDARD.encode(truncated)).is_err());
        assert!(resolve(root.path(), "peer", "session", &[invalid]).is_err());
    }
}
