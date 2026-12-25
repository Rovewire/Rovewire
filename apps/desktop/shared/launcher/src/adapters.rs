//! The v1 producer uses only stored entries. Parse local headers only after
//! authenticating the entire archive against the built-in catalog or a service-authenticated release.
use crate::platform::DesktopPlatform;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::Path,
    sync::LazyLock,
};
type Result<T> = std::result::Result<T, &'static str>;
const BAD: &str = "invalid_package";
const IO: &str = "installation_io";

#[derive(Deserialize)]
struct AdapterIds {
    legacy: BTreeSet<String>,
    session_host: BTreeSet<String>,
}

static IDS: LazyLock<AdapterIds> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../scripts/distribution/adapter-ids.json"
    ))
    .unwrap()
});

fn known_agent(agent: &str) -> bool {
    IDS.legacy.contains(agent) || IDS.session_host.contains(agent)
}

// A verified index can introduce a supported adapter after the desktop was
// packaged. Without a receipt, only the exact built-in artifact is trusted.
fn select_asset<'a>(
    catalog: &'a Value,
    agent: &str,
    selected: Option<&'a Value>,
) -> Result<&'a Value> {
    if !known_agent(agent) {
        return Err("unknown_agent");
    }
    selected
        .or_else(|| catalog["adapters"][agent]["artifacts"].get(0))
        .ok_or("not_installed")
}

fn valid_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    (1..=6).contains(&parts.len())
        && parts
            .iter()
            .all(|n| (1..=6).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}
fn update_url(agent: &str, version: &str) -> Result<String> {
    if !known_agent(agent) || !valid_version(version) || version.split('.').count() != 6 {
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

// The managed launcher loads different modules from the standalone CLI.
// Both connectors are imported at startup in every shared session host.
fn has_runtime(agent: &str, files: &BTreeMap<&str, &[u8]>) -> bool {
    let session = IDS.session_host.contains(agent);
    let required: &[&str] = match agent {
        "codex" => &[
            "dist/cli.js",
            "dist/index.js",
            "dist/discovery.js",
            "dist/compatibility.js",
            "dist/host.js",
            "dist/server.js",
        ],
        "pi" => &[
            "dist/cli.js",
            "dist/pi/discovery.js",
            "dist/pi/approval.js",
            "dist/host.js",
            "dist/server.js",
        ],
        "dsh" => &["dist/index.js", "dsh-bootstrap.mjs", "dist/dsh-host.js"],
        "claude-code" | "antigravity" => &[
            "dist/cli.js",
            "dist/installation.js",
            "dist/host.js",
            "dist/server.js",
            "dist/driver.js",
            "dist/native-history.js",
            "dist/journal.js",
            "index.mjs",
        ],
        _ if session => &[
            "session-host/acp-config.mjs",
            "session-host/acp-events.mjs",
            "session-host/acp-interactions.mjs",
            "session-host/acp.mjs",
            "session-host/changes.mjs",
            "session-host/controls.mjs",
            "session-host/host.mjs",
            "session-host/index.mjs",
            "session-host/installation.mjs",
            "session-host/interactions.mjs",
            "session-host/inventory.mjs",
            "session-host/pool.mjs",
            "session-host/rpc.mjs",
            "session-host/turn.mjs",
            "session-host/zcode-projection.mjs",
            "session-host/zcode-rpc.mjs",
            "session-host/zcode.mjs",
        ],
        _ => return false,
    };
    let present = |name: &str| files.get(name).is_some_and(|data| !data.is_empty());
    if !present("launch.mjs") || !required.iter().all(|name| present(name)) {
        return false;
    }

    // The original five shipped before common exported server and journal.
    // Check the modules declared by this authenticated package, including any
    // newer exports, without imposing the new layout on those installations.
    let Some(common) = files
        .get("node_modules/@rovewire-labs/common/package.json")
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
    else {
        return false;
    };
    let Some(exports) = common["exports"].as_object() else {
        return false;
    };
    if common["name"] != "@rovewire-labs/common"
        || common["type"] != "module"
        || ![".", "./contract-data", "./workspace", "./launch-contract"]
            .iter()
            .all(|key| exports.contains_key(*key))
        || (session && (!exports.contains_key("./journal") || !exports.contains_key("./server")))
    {
        return false;
    }
    exports.iter().all(|(key, target)| {
        let Some(path) = target.as_str().and_then(|s| s.strip_prefix("./dist/")) else {
            return false;
        };
        let Some(name) = path.strip_suffix(".js") else {
            return false;
        };
        let valid = (key == "." && name == "index") || key.strip_prefix("./") == Some(name);
        valid && present(&format!("node_modules/@rovewire-labs/common/dist/{path}"))
    })
}

fn read(path: &Path, size: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take(size as u64 + 1).read_to_end(&mut data))
        .map_err(|_| IO)?;
    Ok(data)
}
// Only a first import without a bundled pin needs a sidecar. The service
// verifies the signature using its embedded keys before selecting an asset.
// Neither the ZIP nor its adjacent index can supply a local path or a URL.
pub(crate) fn offline_selection(agent: &str, file: &Path, pinned: bool) -> Result<Value> {
    let catalog: Value = serde_json::from_str(include_str!("../rules/catalog.json")).unwrap();
    if !known_agent(agent) {
        return Err("unknown_agent");
    }
    if pinned || select_asset(&catalog, agent, None).is_ok() {
        return Ok(json!({"selected":true}));
    }
    signed_selection(file)
}

fn signed_selection(file: &Path) -> Result<Value> {
    const LIMIT: usize = 65_536;
    let path = file.with_file_name("index.json");
    let meta = fs::symlink_metadata(&path).map_err(|_| "invalid_index")?;
    if !meta.file_type().is_file() || meta.len() > LIMIT as u64 {
        return Err("invalid_index");
    }
    let data = read(&path, LIMIT)?;
    if data.len() > LIMIT {
        return Err("invalid_index");
    }
    let envelope: Value = serde_json::from_slice(&data).map_err(|_| "invalid_index")?;
    let payload = envelope["payload"].as_str().ok_or("invalid_index")?;
    let signature = envelope["signature"].as_str().ok_or("invalid_index")?;
    Ok(json!({"selected":true,"index":{"payload":payload,"signature":signature}}))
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
    let asset = select_asset(&catalog, agent, selected)?;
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
    if !has_runtime(agent, &files)
        || package["version"] != version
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
    use super::{IDS, has_runtime, select_asset, supports_node, update_url, valid_version};
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn first_offline_import_forwards_only_a_bounded_adjacent_envelope() {
        let root = tempfile::tempdir().unwrap();
        let zip = root.path().join("adapter.zip");
        let index = root.path().join("index.json");
        assert_eq!(super::signed_selection(&zip), Err("invalid_index"));
        for bad in [b"{}".to_vec(), vec![b' '; 65_537]] {
            std::fs::write(&index, bad).unwrap();
            assert_eq!(super::signed_selection(&zip), Err("invalid_index"));
        }
        let envelope = json!({"payload":"body","signature":"sig","path":"ignored"});
        std::fs::write(&index, envelope.to_string()).unwrap();
        assert_eq!(super::signed_selection(&zip).unwrap(),
            json!({"selected":true,"index":{"payload":"body","signature":"sig"}}));
        assert_eq!(super::offline_selection("kimi-code", &zip, true).unwrap(),
            json!({"selected":true}));
    }

    #[test]
    fn signed_assets_can_extend_a_legacy_catalog_only_for_supported_agents() {
        let builtin = json!({"sha256": "builtin"});
        let catalog = json!({"adapters": {"pi": {"artifacts": [builtin]}}});
        let version = "0.0.1.26.1225.2";
        let signed = json!({"version": version, "sha256": "selected"});
        assert_eq!(select_asset(&catalog, "pi", None), Ok(&builtin));
        assert_eq!(select_asset(&catalog, "pi", Some(&signed)), Ok(&signed));
        for agent in &IDS.session_host {
            assert_eq!(select_asset(&catalog, agent, None), Err("not_installed"));
            assert_eq!(select_asset(&catalog, agent, Some(&signed)), Ok(&signed));
            let url = update_url(agent, version).unwrap();
            assert_eq!(
                url,
                format!(
                    "https://github.com/Rovewire/Rovewire-Adapter/releases/download/v{version}/{agent}-windows-x64-v{version}.zip"
                )
            );
        }
        for agent in ["", "qoder-cn", "../pi", "cursor/extra", "arbitrary"] {
            assert_eq!(
                select_asset(&catalog, agent, Some(&signed)),
                Err("unknown_agent")
            );
            assert!(update_url(agent, version).is_err());
        }
    }

    fn assert_runtime(agent: &str, modules: &[&str], expanded_common: bool) {
        let mut common = json!({
            "name": "@rovewire-labs/common", "type": "module",
            "exports": {
                ".": "./dist/index.js",
                "./gateway-transport": "./dist/gateway-transport.js",
                "./gateway-wire": "./dist/gateway-wire.js",
                "./json": "./dist/json.js",
                "./manifest": "./dist/manifest.js",
                "./session-exchange": "./dist/session-exchange.js",
                "./live-window": "./dist/live-window.js",
                "./contract-data": "./dist/contract-data.js",
                "./workspace": "./dist/workspace.js",
                "./launch-contract": "./dist/launch-contract.js"
            }
        });
        if expanded_common {
            common["exports"]["./journal"] = json!("./dist/journal.js");
            common["exports"]["./server"] = json!("./dist/server.js");
        }
        let package = serde_json::to_vec(&common).unwrap();
        let paths: Vec<_> = common["exports"]
            .as_object()
            .unwrap()
            .values()
            .map(|v| {
                let path = v.as_str().unwrap().strip_prefix("./").unwrap();
                format!("node_modules/@rovewire-labs/common/{path}")
            })
            .collect();
        let mut files: BTreeMap<&str, &[u8]> = BTreeMap::new();
        files.insert("launch.mjs", b"launch");
        let manifest = "node_modules/@rovewire-labs/common/package.json";
        files.insert(manifest, &package);
        let shared = paths.iter().map(String::as_str);
        for path in shared.chain(modules.iter().copied()) {
            files.insert(path, b"module");
        }
        assert!(has_runtime(agent, &files), "{agent} complete");
        for &name in files.keys() {
            let mut incomplete = files.clone();
            incomplete.remove(name);
            assert!(!has_runtime(agent, &incomplete), "{agent} missing {name}");
            incomplete.insert(name, &[]);
            assert!(!has_runtime(agent, &incomplete), "{agent} empty {name}");
        }
        // A file on disk cannot be imported via an absent or misdirected export.
        let mut imports = vec!["./workspace", "./launch-contract"];
        if IDS.session_host.contains(agent) {
            imports.extend(["./journal", "./server"]);
        }
        for key in imports {
            let mut invalid = common.clone();
            invalid["exports"].as_object_mut().unwrap().remove(key);
            let missing = serde_json::to_vec(&invalid).unwrap();
            invalid["exports"][key] = json!("./dist/index.js");
            let redirected = serde_json::to_vec(&invalid).unwrap();
            let mut broken = files.clone();
            broken.insert(manifest, &missing);
            assert!(!has_runtime(agent, &broken), "{agent} unexported {key}");
            broken.insert(manifest, &redirected);
            assert!(!has_runtime(agent, &broken), "{agent} redirected {key}");
        }
    }

    #[test]
    fn compiled_adapters_support_original_and_expanded_common_exports() {
        let cli_host = [
            "index.mjs",
            "dist/cli.js",
            "dist/driver.js",
            "dist/host.js",
            "dist/installation.js",
            "dist/journal.js",
            "dist/native-history.js",
            "dist/server.js",
        ];
        let codex = [
            "dist/cli.js",
            "dist/compatibility.js",
            "dist/discovery.js",
            "dist/host.js",
            "dist/index.js",
            "dist/server.js",
        ];
        let dsh = ["dsh-bootstrap.mjs", "dist/dsh-host.js", "dist/index.js"];
        let pi = [
            "dist/cli.js",
            "dist/host.js",
            "dist/pi/approval.js",
            "dist/pi/discovery.js",
            "dist/server.js",
        ];
        for (agent, paths) in [
            ("codex", codex.as_slice()),
            ("claude-code", cli_host.as_slice()),
            ("antigravity", cli_host.as_slice()),
            ("dsh", dsh.as_slice()),
            ("pi", pi.as_slice()),
        ] {
            assert_runtime(agent, paths, false);
            assert_runtime(agent, paths, true);
        }
    }

    #[test]
    fn session_hosts_need_both_connectors_and_inventory_without_an_adapter_dist() {
        let modules = [
            "session-host/index.mjs",
            "session-host/installation.mjs",
            "session-host/inventory.mjs",
            "session-host/host.mjs",
            "session-host/pool.mjs",
            "session-host/turn.mjs",
            "session-host/changes.mjs",
            "session-host/controls.mjs",
            "session-host/interactions.mjs",
            "session-host/rpc.mjs",
            "session-host/acp.mjs",
            "session-host/acp-config.mjs",
            "session-host/acp-events.mjs",
            "session-host/acp-interactions.mjs",
            "session-host/zcode.mjs",
            "session-host/zcode-rpc.mjs",
            "session-host/zcode-projection.mjs",
        ];
        for agent in &IDS.session_host {
            assert_runtime(agent, &modules, true);
        }
    }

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
