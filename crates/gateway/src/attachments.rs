//! Materialize a verified device object for the local Pi SDK. Names never select paths.
#![cfg(feature = "node-core")]
use crate::{ErrorCode, GatewayError};
use image::{ImageFormat, ImageReader, Limits};
use rovewire_core::canonical::sha256_hex;
use std::{
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
};

fn invalid(message: &'static str) -> GatewayError {
    GatewayError::new(ErrorCode::InvalidRequest, message)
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

pub fn materialize(root: &Path, bytes: &[u8]) -> Result<PathBuf, &'static str> {
    let dir = root.join("turn-attachments");
    let hash = sha256_hex(bytes);
    let path = dir.join(&hash);
    fs::create_dir_all(&dir).map_err(|_| "resource_unavailable")?;
    if dir.is_symlink() {
        return Err("resource_unavailable");
    }
    if !path.exists() {
        let tmp = dir.join(format!(
            "{}.tmp",
            rovewire_core::canonical::sha256_hex(&iroh::SecretKey::generate().to_bytes())
        ));
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|_| "resource_unavailable")?;
        let result = out
            .write_all(bytes)
            .and_then(|_| out.sync_all())
            .and_then(|_| fs::hard_link(&tmp, &path));
        drop(out);
        fs::remove_file(tmp).map_err(|_| "resource_unavailable")?;
        if result.is_err() && !path.exists() {
            return Err("resource_unavailable");
        }
    }
    if path.is_symlink() || fs::read(&path).map_err(|_| "resource_unavailable")? != bytes {
        return Err("integrity_failure");
    }
    Ok(path)
}
