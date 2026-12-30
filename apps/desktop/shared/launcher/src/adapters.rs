//! The v1 producer uses only stored entries. Parse local headers only after
//! authenticating the entire archive against the built-in catalog or a service-authenticated release.
use crate::platform::DesktopPlatform;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        LazyLock, RwLock,
        atomic::{AtomicBool, Ordering},
    },
};
type Result<T> = std::result::Result<T, &'static str>;
const BAD: &str = "invalid_package";
const IO: &str = "installation_io";

// Downloads don't hold this lock. Never publish a repaired tree while an
// explicit removal is validating or unlinking its contents.
static CACHE_ACCESS: RwLock<()> = RwLock::new(());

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

#[derive(PartialEq, Eq)]
struct Asset<'a> {
    sha: &'a str,
    size: usize,
    version: &'a str,
}

fn asset_for<'a>(
    catalog: &'a Value,
    agent: &str,
    selected: Option<&'a Value>,
) -> Result<Asset<'a>> {
    let asset = select_asset(catalog, agent, selected)?;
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
        catalog["catalog_version"].as_str().ok_or(BAD)?
    };
    if !valid_version(version) {
        return Err(BAD);
    }
    Ok(Asset { sha, size, version })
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
        "https://github.com/Rovewire/Rovewire-Adapter/releases/download/v{version}/{agent}-windows-{}-v{version}.zip",
        crate::WINDOWS_ARCH
    ))
}

fn supports_node(minimum: &Value) -> bool {
    fn parts(s: &str) -> Option<[u32; 3]> {
        let mut numbers = s.split('.').map(|n| n.parse::<u32>().ok());
        let parts = [numbers.next()??, numbers.next()??, numbers.next()??];
        numbers.next().is_none().then_some(parts)
    }
    #[cfg(all(windows, target_arch = "aarch64"))]
    let pin: Value = serde_json::from_str(include_str!(
        "../../../../../scripts/distribution/node-windows-arm64.json"
    ))
    .unwrap();
    #[cfg(not(all(windows, target_arch = "aarch64")))]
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
    read_limit(fs::File::open(path).map_err(|_| IO)?, size)
}

fn read_limit(file: impl Read, size: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    file.take(size as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| IO)?;
    Ok(data)
}
// First installs without a bundled pin and repairs of signed releases
// can require a sidecar, even if the agent also has a bundled ZIP. The service
// verifies the signature using its embedded keys before selecting an asset.
// Neither the ZIP nor its adjacent index can supply a local path or a URL.
pub(crate) fn offline_selection(
    agent: &str,
    file: &Path,
    pinned: bool,
    repair_receipt: bool,
) -> Result<Value> {
    let catalog: Value = serde_json::from_str(crate::CATALOG).unwrap();
    if !known_agent(agent) {
        return Err("unknown_agent");
    }
    if pinned || (!repair_receipt && select_asset(&catalog, agent, None).is_ok()) {
        return Ok(json!({"selected":true}));
    }
    // A missing sidecar can still be repaired from a retained signed
    // receipt. The service checks the exact version before installation.
    if repair_receipt
        && fs::symlink_metadata(file.with_file_name(crate::INDEX_NAME))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(json!({"selected":true}));
    }
    signed_selection(file)
}

fn signed_selection(file: &Path) -> Result<Value> {
    const LIMIT: usize = 65_536;
    let path = file.with_file_name(crate::INDEX_NAME);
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

const BUNDLE_PREFIX: &str = "resources/adapters/";
const INDEX_ERROR: &str = "invalid_index";

// The build manifest records which files shipped, including the exact
// signed envelope. It cannot authorize an ID, a release or a ZIP digest.
fn bundle_inventory(directory: &Path, catalog: &Value, build: &Value) -> Result<()> {
    let version = catalog["catalog_version"].as_str().ok_or(BAD)?;
    let lock: Value = serde_json::from_str(crate::ADAPTER_LOCK).unwrap();
    if catalog["schema_version"] != 1
        || catalog["protocol_revision"] != 3
        || build["version"] != version
        || lock["tag"] != format!("v{version}")
        || build["adapter_sha"] != lock["commit"]
        || build["adapter_sha256"] != lock["sha256"]
        || build["r3_contract_sha256"] != lock["r3_contract_sha256"]
    {
        return Err(BAD);
    }
    let pins = build["files"].as_object().ok_or(BAD)?;
    let mut expected = BTreeMap::new();
    for (id, adapter) in catalog["adapters"].as_object().ok_or(BAD)? {
        let asset = asset_for(catalog, id, None)?;
        let artifacts = adapter["artifacts"].as_array().ok_or(BAD)?;
        let artifact = &artifacts[0];
        let pin = pins.get(&format!("{BUNDLE_PREFIX}{id}.zip")).ok_or(BAD)?;
        if artifacts.len() != 1
            || artifact["os"] != "windows"
            || artifact["arch"] != crate::WINDOWS_ARCH
            || artifact["runtime_env"] != "native"
            || artifact["format"] != "zip"
            || artifact["entry"] != "launch.mjs"
            || artifact["url"] != update_url(id, version)?
            || pin["bytes"] != asset.size
            || pin["sha256"] != asset.sha
        {
            return Err(BAD);
        }
        expected.insert(format!("{id}.zip"), asset.size as u64);
    }
    let index = &build["files"]["resources/adapters/index.json"];
    let size = index["bytes"]
        .as_u64()
        .filter(|n| (1..=65_536).contains(n))
        .ok_or(INDEX_ERROR)?;
    expected.insert("index.json".into(), size);
    if pins
        .keys()
        .filter(|name| name.starts_with(BUNDLE_PREFIX))
        .count()
        != expected.len()
    {
        return Err(BAD);
    }
    // Check names and sizes only. Hash and parse just the requested archive.
    for entry in fs::read_dir(directory).map_err(|_| IO)? {
        let entry = entry.map_err(|_| IO)?;
        let name = entry.file_name().into_string().map_err(|_| BAD)?;
        let size = expected.remove(&name).ok_or(BAD)?;
        let meta = entry.metadata().map_err(|_| IO)?;
        if !regular(&meta, false) || meta.len() != size {
            return Err(if name == "index.json" {
                INDEX_ERROR
            } else {
                BAD
            });
        }
    }
    if expected.contains_key("index.json") {
        return Err(INDEX_ERROR);
    }
    if !expected.is_empty() {
        return Err(BAD);
    }
    Ok(())
}

// Probe through the launcher's own layout, then bind installation to the
// same bytes the authenticated service checked with its embedded Ed25519 key.
pub(crate) fn acquire_bundled(
    platform: &impl DesktopPlatform,
    resources: &Path,
    data: &Path,
    params: &Value,
    install: bool,
) -> Result<Value> {
    let agent = params["agent_id"].as_str().ok_or("unknown_agent")?;
    if !known_agent(agent) {
        return Err("unknown_agent");
    }
    if params["bundled"] != true
        || params.as_object().ok_or(BAD)?.keys().any(|k| {
            !matches!(k.as_str(), "agent_id" | "bundled")
                && !(install && matches!(k.as_str(), "asset" | "index_sha256"))
        })
    {
        return Err("invalid_request");
    }
    let root = CacheEntry::open(resources.to_owned(), true, None)?.ok_or(BAD)?;
    let directory = CacheEntry::open(root.path.join("adapters"), true, None)?;
    let build = CacheEntry::resource(root.path.join("build.json"), 1_048_576)?
        .map(|bytes| serde_json::from_slice::<Value>(&bytes).map_err(|_| BAD))
        .transpose()?;
    let Some(directory) = directory else {
        if install
            || build.as_ref().is_some_and(|manifest| {
                manifest["files"]
                    .as_object()
                    .is_none_or(|files| files.keys().any(|name| name.starts_with(BUNDLE_PREFIX)))
            })
        {
            return Err(BAD);
        }
        return Ok(json!({"bundled":false}));
    };
    let build = build.ok_or(BAD)?;
    let frozen = crate::CATALOG.replace("\r\n", "\n");
    let catalog: Value = serde_json::from_str(&frozen).unwrap();
    let catalog_pin = &build["files"]["resources/catalog.json"];
    if catalog_pin["bytes"] != frozen.len()
        || catalog_pin["sha256"] != platform.sha256(frozen.as_bytes()).map_err(|_| IO)?
        || CacheEntry::resource(root.path.join("catalog.json"), frozen.len())?.as_deref()
            != Some(frozen.as_bytes())
    {
        return Err(BAD);
    }
    let (id, _) = catalog["adapters"]
        .as_object()
        .ok_or(BAD)?
        .get_key_value(agent)
        .ok_or(BAD)?;
    bundle_inventory(&directory.path, &catalog, &build)?;
    let index = CacheEntry::resource(directory.path.join("index.json"), 65_536)
        .map_err(|_| INDEX_ERROR)?
        .ok_or(INDEX_ERROR)?;
    let digest = platform.sha256(&index).map_err(|_| IO)?;
    let pin = &build["files"]["resources/adapters/index.json"];
    if pin["sha256"] != digest || pin["bytes"] != index.len() {
        return Err(INDEX_ERROR);
    }
    if !install {
        let raw = std::str::from_utf8(&index).map_err(|_| INDEX_ERROR)?;
        return Ok(json!({"bundled":true,"index":raw}));
    }
    if params["index_sha256"] != digest {
        return Err(INDEX_ERROR);
    }
    let asset = asset_for(&catalog, id, None)?;
    let selected = &params["asset"];
    check_asset_fields(selected)?;
    if asset_for(&catalog, id, Some(selected))? != asset {
        return Err(BAD);
    }
    let bytes =
        CacheEntry::resource(directory.path.join(format!("{id}.zip")), asset.size)?.ok_or(BAD)?;
    publish(platform, &cache_root(data)?, id, &asset, &bytes, true)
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

fn verified_files<'a>(
    platform: &impl DesktopPlatform,
    agent: &str,
    asset: &Asset<'_>,
    bytes: &'a [u8],
) -> Result<BTreeMap<&'a str, &'a [u8]>> {
    if bytes.len() != asset.size || platform.sha256(bytes).map_err(|_| IO)? != asset.sha {
        return Err(BAD);
    }
    let files = entries(bytes).ok_or(BAD)?;
    let manifest: Value =
        serde_json::from_slice(files.get("adapter.json").ok_or(BAD)?).map_err(|_| BAD)?;
    let package: Value =
        serde_json::from_slice(files.get("package.json").ok_or(BAD)?).map_err(|_| BAD)?;
    if !has_runtime(agent, &files)
        || package["version"] != asset.version
        || manifest["agent_id"] != agent
        || manifest["adapter_id"] != agent
        || manifest["version"] != asset.version
        || manifest["platform"] != "windows"
        || manifest["arch"] != crate::WINDOWS_ARCH
        || manifest["entry"] != "launch.mjs"
        || manifest["protocol_revision"] != 3
        || manifest["launch_contract"] != 1
        || !supports_node(&manifest["min_node_version"])
        || manifest["runtime"] != "node"
    {
        return Err(BAD);
    }
    Ok(files)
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
    let catalog: Value = serde_json::from_str(crate::CATALOG).unwrap();
    let asset = asset_for(&catalog, agent, selected)?;
    let Asset { sha, size, version } = asset;
    let base = cache_root(data)?;
    let bytes = if !install {
        let archive = base.join(sha).join("package.zip");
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
    publish(platform, &base, agent, &asset, &bytes, install)
}

fn cache_root(data: &Path) -> Result<PathBuf> {
    let base = data.join("adapters");
    fs::create_dir_all(&base).map_err(|_| IO)?;
    if !plain(&fs::symlink_metadata(&base).map_err(|_| IO)?, true)
        || base.canonicalize().map_err(|_| IO)?.parent()
            != Some(&data.canonicalize().map_err(|_| IO)?)
    {
        return Err(IO);
    }
    Ok(base)
}

fn publish(
    platform: &impl DesktopPlatform,
    base: &Path,
    agent: &str,
    asset: &Asset<'_>,
    bytes: &[u8],
    install: bool,
) -> Result<Value> {
    let Asset { sha, version, .. } = *asset;
    let dest = base.join(sha);
    let mut files = verified_files(platform, agent, asset, bytes)?;
    files.insert("package.zip", bytes);
    let _access = CACHE_ACCESS.read().map_err(|_| IO)?;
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
    let stage = tempfile::tempdir_in(base).map_err(|_| IO)?;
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

/// Inspect must reject hard links. Remove must operate on the same opened
/// object, without clearing attributes through an unverified path.
pub enum CacheAction {
    Inspect,
    Remove,
}

pub type CacheFileOp = fn(&fs::File, CacheAction) -> io::Result<()>;

struct CacheEntry {
    path: PathBuf,
    file: fs::File,
    initial: fs::Metadata,
}

fn plain(meta: &fs::Metadata, directory: bool) -> bool {
    regular(meta, directory) && (directory || meta.permissions().readonly())
}

fn regular(meta: &fs::Metadata, directory: bool) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & REPARSE_POINT != 0 {
            return false;
        }
    }
    if directory {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}

impl CacheEntry {
    fn open(
        path: PathBuf,
        directory: bool,
        operation: Option<CacheFileOp>,
    ) -> Result<Option<Self>> {
        Self::open_checked(path, directory, operation, plain)
    }

    // Installer files may be writable. Keep the stricter read-only and
    // native handle checks for removal of published cache entries.
    fn resource(path: PathBuf, limit: usize) -> Result<Option<Vec<u8>>> {
        let Some(entry) = Self::open_checked(path, false, None, regular)? else {
            return Ok(None);
        };
        let size = entry.initial.len();
        if size == 0 || size > limit as u64 {
            return Err(BAD);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if entry.initial.nlink() != 1 {
                return Err(BAD);
            }
        }
        let bytes = read_limit(&entry.file, size as usize)?;
        if bytes.len() as u64 != size {
            return Err(BAD);
        }
        Ok(Some(bytes))
    }

    fn open_checked(
        path: PathBuf,
        directory: bool,
        operation: Option<CacheFileOp>,
        valid: fn(&fs::Metadata, bool) -> bool,
    ) -> Result<Option<Self>> {
        let before = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(IO),
        };
        if !valid(&before, directory) {
            return Err(BAD);
        }
        let mut options = fs::File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
            const BACKUP_SEMANTICS: u32 = 0x0200_0000;
            const GENERIC_READ: u32 = 0x8000_0000;
            const DELETE: u32 = 0x0001_0000;
            const SHARE_READ: u32 = 1;
            const SHARE_WRITE: u32 = 2;
            // Hold ancestors against rename and retain the exact handles
            // we verified, including DELETE access only inside this package.
            options.custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS);
            if operation.is_some() {
                options
                    .access_mode(GENERIC_READ | DELETE)
                    .share_mode(SHARE_READ);
            } else if directory {
                options.share_mode(SHARE_READ | SHARE_WRITE);
            } else {
                options.share_mode(SHARE_READ);
            }
        }
        let file = options.open(&path).map_err(|_| IO)?;
        let meta = file.metadata().map_err(|_| IO)?;
        if !valid(&meta, directory) {
            return Err(BAD);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if (before.dev(), before.ino()) != (meta.dev(), meta.ino()) {
                return Err(BAD);
            }
        }
        if let Some(op) = operation {
            op(&file, CacheAction::Inspect).map_err(|_| BAD)?;
        }
        Ok(Some(Self {
            path,
            file,
            initial: meta,
        }))
    }

    fn recheck(&self) -> Result<()> {
        let now = fs::symlink_metadata(&self.path).map_err(|_| BAD)?;
        if !plain(&now, self.initial.is_dir())
            || now.modified().map_err(|_| IO)? != self.initial.modified().map_err(|_| IO)?
        {
            return Err(BAD);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let identity = |m: &fs::Metadata| (m.dev(), m.ino(), m.ctime(), m.ctime_nsec());
            if identity(&now) != identity(&self.initial) {
                return Err(BAD);
            }
        }
        Ok(())
    }

    fn unlink(self, operation: CacheFileOp) -> Result<()> {
        operation(&self.file, CacheAction::Remove).map_err(|_| IO)
    }
}

fn removal_asset<'a>(catalog: &'a Value, params: &'a Value) -> Result<(&'a str, Asset<'a>)> {
    let request = params.as_object().ok_or("invalid_request")?;
    if request
        .keys()
        .any(|k| !matches!(k.as_str(), "agent_id" | "asset"))
    {
        return Err("invalid_request");
    }
    let agent = params["agent_id"].as_str().ok_or("unknown_agent")?;
    let selected = request.get("asset");
    if let Some(value) = selected {
        check_asset_fields(value)?;
    }
    let asset = asset_for(catalog, agent, selected)?;
    if asset.sha.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(BAD);
    }
    Ok((agent, asset))
}

fn check_asset_fields(value: &Value) -> Result<()> {
    let fields = value.as_object().ok_or(BAD)?;
    if fields
        .keys()
        .any(|k| !matches!(k.as_str(), "version" | "sha256" | "size_bytes" | "notes"))
        || fields.get("notes").is_some_and(|notes| !notes.is_string())
    {
        return Err(BAD);
    }
    Ok(())
}

fn valid_cache_name(name: &str) -> bool {
    // entries() has already rejected empty segments, traversal, backslashes,
    // streams and trailing dots/spaces. Reject Windows device aliases too.
    let stem = name
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    !name.contains(['<', '>', '"', '|', '?', '*'])
        && !name.chars().any(char::is_control)
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(*prefix)
                .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
        })
}

/// Only the authenticated service selects a receipt. The trusted layout and
/// digest determine the entire location. Never search siblings or create a
/// missing cache, and never treat an existing but incomplete tree as absent.
pub fn remove_selected(
    platform: &impl DesktopPlatform,
    data: &Path,
    params: &Value,
    operation: CacheFileOp,
    cancelled: &AtomicBool,
) -> Result<Value> {
    let catalog: Value = serde_json::from_str(crate::CATALOG).unwrap();
    let missing = json!({"removed":false});
    let (agent, asset) = match removal_asset(&catalog, params) {
        Err("not_installed") => return Ok(missing),
        result => result?,
    };
    if !data.is_absolute() || data.file_name().is_none() {
        return Err(BAD);
    }
    let _access = CACHE_ACCESS.write().map_err(|_| IO)?;
    if cancelled.load(Ordering::Relaxed) {
        return Err("cancelled");
    }
    let mut ancestors = Vec::new();
    let mut parent = PathBuf::new();
    for part in data.components() {
        use std::path::Component;
        parent.push(part);
        match part {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::Normal(_) => {}
            _ => return Err(BAD),
        }
        let Some(dir) = CacheEntry::open(parent.clone(), true, None)? else {
            return Ok(missing);
        };
        ancestors.push(dir);
    }
    let Some(cache) = CacheEntry::open(parent.join("adapters"), true, None)? else {
        return Ok(missing);
    };
    let Some(root) = CacheEntry::open(cache.path.join(asset.sha), true, Some(operation))? else {
        return Ok(missing);
    };
    let base = parent.canonicalize().map_err(|_| IO)?.join("adapters");
    if cache.path.canonicalize().map_err(|_| IO)? != base
        || root.path.canonicalize().map_err(|_| IO)? != base.join(asset.sha)
    {
        return Err(BAD);
    }

    let archive =
        CacheEntry::open(root.path.join("package.zip"), false, Some(operation))?.ok_or(BAD)?;
    let bytes = read_limit(&archive.file, asset.size)?;
    let expected = verified_files(platform, agent, &asset, &bytes)?;
    remove_verified_tree(root, archive, expected, operation, cancelled)?;
    Ok(json!({"removed":true}))
}

fn remove_verified_tree(
    root: CacheEntry,
    archive: CacheEntry,
    mut expected: BTreeMap<&str, &[u8]>,
    operation: CacheFileOp,
    cancelled: &AtomicBool,
) -> Result<()> {
    let mut expected_dirs = BTreeSet::new();
    for &name in expected.keys() {
        if name.eq_ignore_ascii_case("package.zip") || !name.split('/').all(valid_cache_name) {
            return Err(BAD);
        }
        for (index, _) in name.match_indices('/') {
            expected_dirs.insert(&name[..index]);
        }
    }

    // Traverse only the directories implied by authenticated ZIP entries.
    // Keep every parent and file open until the complete tree has matched.
    let mut dirs = vec![(String::new(), root)];
    let mut files = vec![archive];
    let mut saw_archive = false;
    let mut index = 0;
    while index < dirs.len() {
        let prefix = dirs[index].0.clone();
        for entry in fs::read_dir(&dirs[index].1.path).map_err(|_| IO)? {
            let entry = entry.map_err(|_| IO)?;
            let name = entry.file_name().into_string().map_err(|_| BAD)?;
            let key = format!("{prefix}{name}");
            if key == "package.zip" {
                saw_archive = true;
            } else if expected_dirs.remove(key.as_str()) {
                let child = CacheEntry::open(entry.path(), true, Some(operation))?.ok_or(BAD)?;
                dirs.push((format!("{key}/"), child));
            } else {
                let content = expected.remove(key.as_str()).ok_or(BAD)?;
                let file = CacheEntry::open(entry.path(), false, Some(operation))?.ok_or(BAD)?;
                if read_limit(&file.file, content.len())? != content {
                    return Err(BAD);
                }
                files.push(file);
            }
        }
        index += 1;
    }
    if !saw_archive || !expected_dirs.is_empty() || !expected.is_empty() {
        return Err(BAD);
    }
    for file in &files {
        file.recheck()?;
    }
    for (_, dir) in &dirs {
        dir.recheck()?;
    }
    if cancelled.load(Ordering::Relaxed) {
        return Err("cancelled");
    }

    // No cancellation after the first unlink. Remove verified objects only,
    // then empty directories bottom-up. Never recursively delete by pathname.
    for file in files.into_iter().rev() {
        file.unlink(operation)?;
    }
    for (_, dir) in dirs.into_iter().rev() {
        dir.unlink(operation)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{IDS, has_runtime, select_asset, supports_node, update_url, valid_version};
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn removal_accepts_only_a_known_pin_or_the_verified_asset_shape() {
        use super::removal_asset;
        let catalog: serde_json::Value = serde_json::from_str(crate::CATALOG).unwrap();
        let builtin = json!({"agent_id":"pi"});
        let (_, pin) = removal_asset(&catalog, &builtin).unwrap();
        assert_eq!(catalog["adapters"]["pi"]["artifacts"][0]["sha256"], pin.sha);
        let asset = json!({
            "version":"0.0.1.26.1225.2", "size_bytes":413, "sha256":"b".repeat(64),
            "notes":"selected release"
        });
        for agent in &IDS.session_host {
            let mut params = json!({"agent_id":agent,"asset":asset});
            let (selected, pin) = removal_asset(&catalog, &params).unwrap();
            assert_eq!(selected, agent);
            assert_eq!(asset["sha256"], pin.sha);
            params["asset"].as_object_mut().unwrap().remove("notes");
            assert!(removal_asset(&catalog, &params).is_ok());
        }
        for bad in [
            json!({"agent_id":"pi","asset":null}),
            json!({"agent_id":"pi","path":"other"}),
            json!({"agent_id":"pi","offline":true}),
            json!({"agent_id":"qoder-cn","asset":asset}),
            json!({"agent_id":"../pi","asset":asset}),
            json!({"agent_id":"pi","asset":{"path":"other"}}),
        ] {
            assert!(removal_asset(&catalog, &bad).is_err(), "{bad}");
        }
        for (key, value) in [
            ("sha256", json!("C:".to_owned() + &"a".repeat(62))),
            ("sha256", json!("A".repeat(64))),
            ("sha256", json!("../".to_owned() + &"a".repeat(61))),
            ("size_bytes", json!(0)),
            ("size_bytes", json!(67_108_865)),
            ("version", json!("../1")),
            ("path", json!("other")),
        ] {
            let mut params = json!({"agent_id":"pi","asset":asset});
            params["asset"][key] = value;
            assert!(removal_asset(&catalog, &params).is_err(), "{params}");
        }
    }

    #[cfg(target_os = "linux")]
    mod removal {
        use super::super::{BAD, CacheAction, CacheEntry, remove_verified_tree};
        use std::{
            collections::BTreeMap,
            fs, io,
            os::{
                fd::AsRawFd,
                unix::fs::{MetadataExt, PermissionsExt, symlink},
            },
            path::Path,
            sync::atomic::AtomicBool,
        };

        // Model the native callback on isolated fixtures. The shipping shell
        // uses the OS handle directly and never resolves a path for deletion.
        fn fixture_op(file: &fs::File, action: CacheAction) -> io::Result<()> {
            let meta = file.metadata()?;
            if meta.is_file() && meta.nlink() != 1 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if let CacheAction::Remove = action {
                let path = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?;
                if meta.is_dir() {
                    fs::remove_dir(path)?;
                } else {
                    fs::remove_file(path)?;
                }
            }
            Ok(())
        }

        fn readonly(file: &Path, bytes: &[u8]) {
            fs::write(file, bytes).unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o444)).unwrap();
        }

        fn remove(root: &Path, cancelled: bool) -> super::super::Result<()> {
            let open = |path, dir| CacheEntry::open(path, dir, Some(fixture_op))?.ok_or(BAD);
            let root = open(root.to_owned(), true)?;
            let archive = open(root.path.join("package.zip"), false)?;
            let files: BTreeMap<&str, &[u8]> = BTreeMap::from([
                ("launch.mjs", b"entry".as_slice()),
                ("dist/host.js", b"host".as_slice()),
            ]);
            remove_verified_tree(
                root,
                archive,
                files,
                fixture_op,
                &AtomicBool::new(cancelled),
            )
        }

        #[test]
        fn replacing_a_verified_archive_aborts_before_the_first_unlink() {
            let tmp = tempfile::tempdir().unwrap();
            let package = tmp.path().join("package");
            fs::create_dir(&package).unwrap();
            let path = package.join("package.zip");
            let entry = package.join("launch.mjs");
            readonly(&path, b"verified");
            readonly(&entry, b"entry");
            let open = |path, dir| {
                CacheEntry::open(path, dir, Some(fixture_op))
                    .unwrap()
                    .unwrap()
            };
            let root = open(package, true);
            let archive = open(path.clone(), false);
            let moved = tmp.path().join("original");
            fs::rename(&path, &moved).unwrap();
            readonly(&path, b"replaced");
            let files = BTreeMap::from([("launch.mjs", b"entry".as_slice())]);
            assert_eq!(
                remove_verified_tree(root, archive, files, fixture_op, &AtomicBool::new(false)),
                Err(BAD)
            );
            assert_eq!(fs::read(moved).unwrap(), b"verified");
            assert_eq!(fs::read(path).unwrap(), b"replaced");
            assert_eq!(fs::read(entry).unwrap(), b"entry");
        }

        #[test]
        fn remove_uses_exact_membership_and_preserves_siblings_and_links() {
            for damage in [
                "missing",
                "modified",
                "extra",
                "empty-dir",
                "symlink",
                "hardlink",
                "dir-link",
                "zip-link",
                "root-link",
                "cancelled",
                "intact",
            ] {
                let tmp = tempfile::tempdir().unwrap();
                let cache = tmp.path().join("adapters");
                let root = cache.join("a".repeat(64));
                let other = cache.join("b".repeat(64));
                for dir in [&root, &other] {
                    fs::create_dir_all(dir.join("dist")).unwrap();
                    readonly(&dir.join("package.zip"), b"archive");
                    readonly(&dir.join("launch.mjs"), b"entry");
                    readonly(&dir.join("dist/host.js"), b"host");
                }
                let host = root.join("dist/host.js");
                let outside = other.join("dist/host.js");
                match damage {
                    "missing" => fs::remove_file(&host).unwrap(),
                    "modified" => {
                        fs::remove_file(&host).unwrap();
                        readonly(&host, b"edit");
                    }
                    "extra" => readonly(&root.join("local"), b"user data"),
                    "empty-dir" => fs::create_dir(root.join("dist/empty")).unwrap(),
                    "symlink" | "hardlink" => {
                        fs::remove_file(&host).unwrap();
                        if damage == "symlink" {
                            symlink(&outside, &host).unwrap();
                        } else {
                            fs::hard_link(&outside, &host).unwrap();
                        }
                    }
                    "dir-link" | "zip-link" | "root-link" => {
                        let (from, to) = match damage {
                            "dir-link" => (root.join("dist"), other.join("dist")),
                            "zip-link" => (root.join("package.zip"), other.join("package.zip")),
                            _ => (root.clone(), other.clone()),
                        };
                        fs::rename(&from, tmp.path().join("saved")).unwrap();
                        symlink(to, from).unwrap();
                    }
                    _ => {}
                }
                let result = remove(&root, damage == "cancelled");
                match damage {
                    "intact" => {
                        assert_eq!(result, Ok(()));
                        assert!(!root.exists());
                    }
                    "cancelled" => assert_eq!(result, Err("cancelled")),
                    _ => assert_eq!(result, Err(BAD), "{damage}"),
                }
                if damage != "intact" {
                    assert_eq!(fs::read(root.join("launch.mjs")).unwrap(), b"entry");
                    assert_eq!(fs::read(root.join("package.zip")).unwrap(), b"archive");
                }
                assert_eq!(fs::read(&outside).unwrap(), b"host");
                assert!(outside.metadata().unwrap().permissions().readonly());
            }
        }
    }

    #[test]
    fn first_offline_import_forwards_only_a_bounded_adjacent_envelope() {
        let root = tempfile::tempdir().unwrap();
        let zip = root.path().join("adapter.zip");
        let index = root.path().join(crate::INDEX_NAME);
        assert_eq!(super::signed_selection(&zip), Err("invalid_index"));
        for bad in [b"{}".to_vec(), vec![b' '; 65_537]] {
            std::fs::write(&index, bad).unwrap();
            assert_eq!(super::signed_selection(&zip), Err("invalid_index"));
        }
        let envelope = json!({"payload":"body","signature":"sig","path":"ignored"});
        std::fs::write(&index, envelope.to_string()).unwrap();
        assert_eq!(
            super::signed_selection(&zip).unwrap(),
            json!({"selected":true,"index":{"payload":"body","signature":"sig"}})
        );
        assert_eq!(
            super::offline_selection("pi", &zip, false, false).unwrap(),
            json!({"selected":true})
        );
        assert_eq!(
            super::offline_selection("pi", &zip, false, true).unwrap(),
            json!({"selected":true,"index":{"payload":"body","signature":"sig"}})
        );
        std::fs::remove_file(&index).unwrap();
        assert_eq!(
            super::offline_selection("pi", &zip, false, true).unwrap(),
            json!({"selected":true})
        );
        assert_eq!(
            super::offline_selection("kimi-code", &zip, true, false).unwrap(),
            json!({"selected":true})
        );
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
                    "https://github.com/Rovewire/Rovewire-Adapter/releases/download/v{version}/{agent}-windows-{}-v{version}.zip",
                    crate::WINDOWS_ARCH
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
        let catalog: serde_json::Value = serde_json::from_str(crate::CATALOG).unwrap();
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
