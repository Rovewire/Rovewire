//! The v1 producer uses only stored entries. Parse local headers only after
//! authenticating the entire archive against the built-in catalog or a service-authenticated release.
use crate::platform::DesktopPlatform;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    path::Path,
};
type Result<T> = std::result::Result<T, &'static str>;
const BAD: &str = "invalid_package";
const IO: &str = "installation_io";
fn valid_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    (1..=6).contains(&parts.len())
        && parts
            .iter()
            .all(|n| (1..=6).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}
fn update_url(agent: &str, version: &str) -> Result<String> {
    if !valid_version(version) || version.split('.').count() != 6 {
        return Err(BAD);
    }
    Ok(format!(
        "https://github.com/Rovewire/Rovewire-Adapter/releases/download/v{version}/{agent}-windows-x64-v{version}.zip"
    ))
}

fn supports_node(minimum: &Value) -> bool {
    fn parts(s: &str) -> Option<[u32; 3]> {
        let mut numbers = s.split('.').map(|n| n.parse::<u32>().ok());
        let parts = [numbers.next()??, numbers.next()??, numbers.next()??];
        numbers.next().is_none().then_some(parts)
    }
    let pin: Value = serde_json::from_str(include_str!(
        "../../../../../scripts/distribution/node-windows-x64.json"
    ))
    .unwrap();
    match (
        minimum.as_str().and_then(parts),
        pin["version"].as_str().and_then(parts),
    ) {
        (Some(required), Some(runtime)) => required <= runtime,
        _ => false,
    }
}

fn entries(mut bytes: &[u8]) -> Option<BTreeMap<&str, &[u8]>> {
    let mut files = BTreeMap::new();
    while bytes.starts_with(b"PK\x03\x04") {
        let header = bytes.get(..30)?;
        let word = |i: usize| u16::from_le_bytes([header[i], header[i + 1]]) as usize;
        if word(8) != 0 || word(6) & !2048 != 0 {
            return None;
        }
        let size = u32::from_le_bytes(header[18..22].try_into().ok()?) as usize;
        let name = std::str::from_utf8(bytes.get(30..30 + word(26))?).ok()?;
        if name
            .split('/')
            .any(|p| p.is_empty() || p.ends_with(['.', ' ']) || p.contains([':', '\\', '\0']))
        {
            return None;
        }
        let start = 30 + word(26) + word(28);
        if files
            .insert(name, bytes.get(start..start.checked_add(size)?)?)
            .is_some()
        {
            return None;
        }
        bytes = &bytes[start + size..];
    }
    (bytes.starts_with(b"PK\x01\x02") && files.contains_key("launch.mjs")).then_some(files)
}
fn read(path: &Path, size: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take(size as u64 + 1).read_to_end(&mut data))
        .map_err(|_| IO)?;
    Ok(data)
}
fn matches_tree(root: &Path, dir: &Path, expected: &mut BTreeMap<&str, &[u8]>) -> Option<()> {
    for e in fs::read_dir(dir).ok()? {
        let e = e.ok()?;
        let ty = e.file_type().ok()?;
        let p = e.path();
        if ty.is_dir() {
            matches_tree(root, &p, expected)?
        } else if ty.is_file() {
            let key = p.strip_prefix(root).ok()?.to_str()?.replace('\\', "/");
            let bytes = expected.remove(key.as_str())?;
            if read(&p, bytes.len()).ok()? != bytes {
                return None;
            }
        } else {
            return None;
        }
    }
    Some(())
}
pub fn acquire(
    platform: &impl DesktopPlatform,
    data: &Path,
    agent: &str,
    install: bool,
    offline: Option<&Path>,
    progress: impl FnMut(usize, usize) -> io::Result<()>,
) -> Result<Value> {
    acquire_selected(platform, data, agent, install, offline, None, progress)
}

// Only the authenticated Local Service can supply a verified release.
// Never accept download locations, directory names or entry points over IPC.
pub fn acquire_selected(
    platform: &impl DesktopPlatform,
    data: &Path,
    agent: &str,
    install: bool,
    offline: Option<&Path>,
    selected: Option<&Value>,
    mut progress: impl FnMut(usize, usize) -> io::Result<()>,
) -> Result<Value> {
    let catalog: Value = serde_json::from_str(include_str!("../rules/catalog.json")).unwrap();
    let builtin = &catalog["adapters"][agent]["artifacts"][0];
    if builtin.is_null() {
        return Err("unknown_agent");
    }
    let asset = selected.unwrap_or(builtin);
    let sha = asset["sha256"].as_str().ok_or(BAD)?;
    let size = asset["size_bytes"]
        .as_u64()
        .filter(|s| (1..=67108864).contains(s))
        .ok_or(BAD)? as usize;
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(BAD);
    }
    let version = if selected.is_some() {
        asset["version"].as_str().ok_or(BAD)?
    } else {
        catalog["catalog_version"].as_str().unwrap()
    };
    if !valid_version(version) {
        return Err(BAD);
    }
    let base = data.join("adapters");
    fs::create_dir_all(&base).map_err(|_| IO)?;
    if base.canonicalize().map_err(|_| IO)?.parent() != Some(&data.canonicalize().map_err(|_| IO)?)
    {
        return Err(IO);
    }
    let dest = base.join(sha);
    let archive = dest.join("package.zip");
    let bytes = if !install {
        if !archive.is_file() {
            return Err("not_installed");
        }
        read(&archive, size)?
    } else if let Some(path) = offline {
        read(path, size)?
    } else {
        if selected.is_none() {
            return Err(BAD);
        }
        let url = update_url(agent, version)?;
        let mut bytes = Vec::with_capacity(size);
        let mut cancelled = false;
        platform
            .download(&url, &mut |chunk| {
                if bytes.len() + chunk.len() > size {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                bytes.extend_from_slice(chunk);
                if let Err(e) = progress(bytes.len(), size) {
                    cancelled = true;
                    return Err(e);
                }
                Ok(())
            })
            .map_err(|_| {
                if cancelled {
                    "cancelled"
                } else {
                    "download_failed"
                }
            })?;
        bytes
    };
    if bytes.len() != size || platform.sha256(&bytes).map_err(|_| IO)? != sha {
        return Err(BAD);
    }
    let mut files = entries(&bytes).ok_or(BAD)?;
    let manifest: Value =
        serde_json::from_slice(files.get("adapter.json").ok_or(BAD)?).map_err(|_| BAD)?;
    let package: Value =
        serde_json::from_slice(files.get("package.json").ok_or(BAD)?).map_err(|_| BAD)?;
    if package["version"] != version
        || manifest["agent_id"] != agent
        || manifest["adapter_id"] != agent
        || manifest["version"] != version
        || manifest["platform"] != "windows"
        || manifest["arch"] != "x64"
        || manifest["entry"] != "launch.mjs"
        || manifest["protocol_revision"] != 3
        || manifest["launch_contract"] != 1
        || !supports_node(&manifest["min_node_version"])
        || manifest["runtime"] != "node"
    {
        return Err(BAD);
    }
    files.insert("package.zip", &bytes);
    let response = json!({"adapter":dest.join("launch.mjs"),"adapter_version":version});
    if dest.is_dir()
        && dest.canonicalize().map_err(|_| IO)? == base.canonicalize().map_err(|_| IO)?.join(sha)
    {
        let mut expected = files.clone();
        if matches_tree(&dest, &dest, &mut expected).is_some() && expected.is_empty() {
            return Ok(response);
        }
    }
    if !install {
        return Err(BAD);
    }
    let stage = tempfile::tempdir_in(&base).map_err(|_| IO)?;
    for (name, content) in files {
        let file = stage.path().join(name);
        fs::create_dir_all(file.parent().unwrap()).map_err(|_| IO)?;
        fs::write(&file, content).map_err(|_| IO)?;
        let mut mode = file.metadata().map_err(|_| IO)?.permissions();
        mode.set_readonly(true);
        fs::set_permissions(file, mode).map_err(|_| IO)?;
    }
    // Never replace a running verified tree. Isolate damaged copies before publishing.
    if dest.exists() {
        fs::rename(&dest, base.join(crate::ipc::random_hex().map_err(|_| IO)?)).map_err(|_| IO)?
    }
    fs::rename(stage.path(), dest).map_err(|_| IO)?;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::{supports_node, update_url, valid_version};

    #[test]
    fn checks_minimum_node_before_install() {
        assert!(supports_node(&serde_json::json!("24.9.0")));
        for bad in ["999.0.0", "24.9", "24.9.x", ""] {
            assert!(!supports_node(&serde_json::json!(bad)));
        }
    }

    #[test]
    fn signed_updates_use_the_install_release() {
        let catalog: serde_json::Value =
            serde_json::from_str(include_str!("../rules/catalog.json")).unwrap();
        let version = catalog["catalog_version"].as_str().unwrap();
        for (agent, entry) in catalog["adapters"].as_object().unwrap() {
            assert_eq!(
                update_url(agent, version).unwrap(),
                entry["artifacts"][0]["url"].as_str().unwrap()
            );
        }
        for bad in ["1.2.3", "1.2.3.4.5.6.7", "1.2.3.4.5.1234567", "../1"] {
            assert!(update_url("pi", bad).is_err());
        }
    }

    #[test]
    fn version_validation_accepts_up_to_six_numeric_segments() {
        for version in ["0.0.1", "0.0.1.26.1224.1", "1", "1.2.3.4.5.6"] {
            assert!(valid_version(version), "{version}");
        }
        for version in [
            "0.0.1.26.1224.1.1",
            "1.2.3.4.5.6.7",
            "0.0.1-beta",
            "0..1",
            "1234567.0.1",
            "v0.0.1",
            "",
        ] {
            assert!(!valid_version(version), "{version}");
        }
    }
}
