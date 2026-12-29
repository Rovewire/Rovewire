use super::*;
use crate::adapters::{acquire_bundled, acquire_selected};

// The service tests exercise Ed25519. Here the platform maps exact fixture
// bytes to their pins so that a same-size mutation changes the digest.
const INDEX: &[u8] = br#"{"payload":"fixture","signature":"fixture"}"#;

fn fixture() -> (Mock, Value) {
    let m = Mock::new();
    let root = m.layout().resources();
    let dir = root.join("adapters");
    fs::create_dir(&dir).unwrap();
    let frozen = include_str!("../../rules/catalog.json").replace("\r\n", "\n");
    let catalog: Value = serde_json::from_str(&frozen).unwrap();
    fs::write(root.join("catalog.json"), &frozen).unwrap();
    let lock: Value =
        serde_json::from_str(include_str!("../../../adapter-assets.lock.json")).unwrap();
    let mut build = json!({
        "version":catalog["catalog_version"], "adapter_sha":lock["commit"],
        "adapter_sha256":lock["sha256"], "r3_contract_sha256":lock["r3_contract_sha256"],
        "files":{
            "resources/catalog.json":{"bytes":frozen.len(),"sha256":"e".repeat(64)},
            "resources/adapters/index.json":{"bytes":INDEX.len(),"sha256":"f".repeat(64)}
        }
    });
    m.digests
        .borrow_mut()
        .push((frozen.into_bytes(), "e".repeat(64)));
    m.digests
        .borrow_mut()
        .push((INDEX.to_vec(), "f".repeat(64)));
    fs::write(dir.join("index.json"), INDEX).unwrap();
    for (id, adapter) in catalog["adapters"].as_object().unwrap() {
        let pin = &adapter["artifacts"][0];
        build["files"][format!("resources/adapters/{id}.zip")] = json!({
            "bytes":pin["size_bytes"],"sha256":pin["sha256"]
        });
        fs::File::create(dir.join(format!("{id}.zip")))
            .unwrap()
            .set_len(pin["size_bytes"].as_u64().unwrap())
            .unwrap();
    }
    fs::write(root.join("build.json"), build.to_string()).unwrap();
    let pin = &catalog["adapters"]["pi"]["artifacts"][0];
    let params = json!({"agent_id":"pi","bundled":true,"index_sha256":"f".repeat(64),
        "asset":{"version":catalog["catalog_version"],"sha256":pin["sha256"],
            "size_bytes":pin["size_bytes"],"notes":"Paired"}});
    (m, params)
}

fn probe(m: &Mock) -> Result<Value, &'static str> {
    acquire_bundled(
        m,
        &m.layout().resources(),
        &m.data,
        &json!({"agent_id":"pi","bundled":true}),
        false,
    )
}

#[test]
fn only_an_absent_legacy_bundle_allows_online_discovery() {
    let m = Mock::new();
    let root = m.layout().resources();
    assert_eq!(probe(&m), Ok(json!({"bundled":false})));
    fs::write(root.join("build.json"), br#"{"files":{}}"#).unwrap();
    assert_eq!(probe(&m), Ok(json!({"bundled":false})));
    fs::create_dir(root.join("adapters")).unwrap();
    assert!(probe(&m).is_err());
    let (m, _) = fixture();
    let root = m.layout().resources();
    fs::rename(root.join("adapters"), root.join("moved")).unwrap();
    assert_eq!(probe(&m), Err("invalid_package"));
}

#[test]
fn probing_checks_the_closed_inventory_and_hashes_only_catalog_and_index() {
    let (m, _) = fixture();
    let root = m.layout().resources();
    let dir = root.join("adapters");
    assert_eq!(
        probe(&m),
        Ok(json!({"bundled":true,"index":std::str::from_utf8(INDEX).unwrap()}))
    );
    assert_eq!(*m.trace.calls.borrow(), ["hash", "hash"]);
    assert!(!m.data.exists());
    let extra = dir.join("other.zip");
    fs::write(&extra, []).unwrap();
    assert_eq!(probe(&m), Err("invalid_package"));
    fs::remove_file(extra).unwrap();
    fs::write(dir.join("index.json"), vec![b'x'; INDEX.len()]).unwrap();
    assert_eq!(probe(&m), Err("invalid_index"));
    fs::write(dir.join("index.json"), vec![0; 65_537]).unwrap();
    assert_eq!(probe(&m), Err("invalid_index"));
    fs::remove_file(dir.join("index.json")).unwrap();
    assert_eq!(probe(&m), Err("invalid_index"));
    fs::write(dir.join("index.json"), INDEX).unwrap();
    fs::write(dir.join("dsh.zip"), b"short").unwrap();
    assert_eq!(probe(&m), Err("invalid_package"));
    fs::remove_file(dir.join("dsh.zip")).unwrap();
    assert_eq!(probe(&m), Err("invalid_package"));
}

#[test]
fn a_changed_envelope_cannot_reuse_the_previous_service_verification() {
    let (m, params) = fixture();
    let root = m.layout().resources();
    let first = probe(&m).unwrap();
    let replacement = first["index"]
        .as_str()
        .unwrap()
        .replace("fixture", "changed");
    let manifest = root.join("build.json");
    let mut build: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    build["files"]["resources/adapters/index.json"]["sha256"] = json!("d".repeat(64));
    fs::write(manifest, build.to_string()).unwrap();
    fs::write(root.join("adapters/index.json"), &replacement).unwrap();
    m.digests
        .borrow_mut()
        .push((replacement.as_bytes().to_vec(), "d".repeat(64)));
    assert_eq!(probe(&m).unwrap()["index"], replacement);
    assert_eq!(
        acquire_bundled(&m, &root, &m.data, &params, true),
        Err("invalid_index")
    );
    assert!(!m.data.exists());
}

#[test]
fn metadata_and_ipc_cannot_change_the_release_or_the_archive_path() {
    let (m, params) = fixture();
    let root = m.layout().resources();
    let install = |request: &Value| acquire_bundled(&m, &root, &m.data, request, true);
    for (field, value) in [
        ("agent_id", json!("../pi")),
        ("agent_id", json!("PI")),
        ("agent_id", json!("dsh")),
        ("path", json!("other.zip")),
        ("url", json!("file:///other")),
        ("offline", json!(true)),
        ("bundled", json!(false)),
        ("index_sha256", json!("a".repeat(64))),
        ("asset", Value::Null),
    ] {
        let mut changed = params.clone();
        changed[field] = value;
        assert!(install(&changed).is_err(), "{field}");
    }
    for (field, value) in [
        ("sha256", json!("a".repeat(64))),
        ("size_bytes", json!(1)),
        ("version", json!("9.9.9.9.9.9")),
        ("path", json!("pi.zip")),
    ] {
        let mut changed = params.clone();
        changed["asset"][field] = value;
        assert_eq!(install(&changed), Err("invalid_package"));
    }
    assert!(!m.data.exists());
    let file = root.join("build.json");
    let build: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    for pointer in [
        "/version",
        "/adapter_sha",
        "/adapter_sha256",
        "/r3_contract_sha256",
        "/files/resources~1catalog.json/sha256",
        "/files/resources~1adapters~1pi.zip/sha256",
        "/files/resources~1adapters~1dsh.zip/bytes",
    ] {
        let mut changed = build.clone();
        *changed.pointer_mut(pointer).unwrap() = json!("other");
        fs::write(&file, changed.to_string()).unwrap();
        assert_eq!(probe(&m), Err("invalid_package"));
    }
    fs::write(&file, build.to_string()).unwrap();
    fs::write(root.join("catalog.json"), b"{}").unwrap();
    assert_eq!(probe(&m), Err("invalid_package"));
}

#[cfg(unix)]
#[test]
fn a_redirected_cache_cannot_publish_inside_a_sibling_directory() {
    use std::os::unix::fs::symlink;
    let (m, params) = fixture();
    let root = m.layout().resources();
    let bytes = package(&params["asset"], "pi");
    fs::write(root.join("adapters/pi.zip"), &bytes).unwrap();
    m.digests
        .borrow_mut()
        .push((bytes, params["asset"]["sha256"].as_str().unwrap().into()));
    let sibling = m.data.join("other");
    fs::create_dir_all(&sibling).unwrap();
    symlink(&sibling, m.data.join("adapters")).unwrap();
    assert_eq!(
        acquire_bundled(&m, &root, &m.data, &params, true),
        Err("installation_io")
    );
    assert_eq!(fs::read_dir(sibling).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn redirected_resources_and_archives_are_rejected_even_when_their_bytes_match() {
    use std::os::unix::fs::symlink;
    let (m, _) = fixture();
    let root = m.layout().resources();
    for path in [
        "adapters/index.json",
        "adapters/pi.zip",
        "adapters",
        "catalog.json",
        "build.json",
        "",
    ] {
        let file = if path.is_empty() {
            root.clone()
        } else {
            root.join(path)
        };
        let target = m.layout().program().join("outside");
        fs::rename(&file, &target).unwrap();
        symlink(&target, &file).unwrap();
        assert!(probe(&m).is_err(), "{path}");
        fs::remove_file(&file).unwrap();
        fs::rename(target, file).unwrap();
    }
}

// An inert stored-entry fixture with the same runtime layout and total
// length as the pinned Pi archive. No adapter module is executed.
fn package(asset: &Value, agent: &str) -> Vec<u8> {
    let mut bytes = vec![];
    let mut add = |name: &str, body: &str| {
        let mut header = [0u8; 30];
        header[..4].copy_from_slice(b"PK\x03\x04");
        header[18..22].copy_from_slice(&(body.len() as u32).to_le_bytes());
        header[22..26].copy_from_slice(&(body.len() as u32).to_le_bytes());
        header[26..28].copy_from_slice(&(name.len() as u16).to_le_bytes());
        bytes.extend_from_slice(&header);
        bytes.extend_from_slice(name.as_bytes());
        bytes.extend_from_slice(body.as_bytes());
    };
    add(
        "adapter.json",
        &json!({
            "version":asset["version"],"agent_id":agent,"adapter_id":agent,
            "platform":"windows","arch":"x64","entry":"launch.mjs","protocol_revision":3,
            "launch_contract":1,"min_node_version":"22.0.0","runtime":"node"
        })
        .to_string(),
    );
    add(
        "package.json",
        &json!({"version":asset["version"]}).to_string(),
    );
    add("node_modules/@rovewire-labs/common/package.json",&json!({
        "name":"@rovewire-labs/common","type":"module","exports":{
            ".":"./dist/index.js","./workspace":"./dist/workspace.js",
            "./contract-data":"./dist/contract-data.js","./launch-contract":"./dist/launch-contract.js"
        }
    }).to_string());
    for name in ["index", "workspace", "contract-data", "launch-contract"] {
        add(
            &format!("node_modules/@rovewire-labs/common/dist/{name}.js"),
            "module",
        );
    }
    for name in [
        "launch.mjs",
        "dist/cli.js",
        "dist/pi/discovery.js",
        "dist/pi/approval.js",
        "dist/host.js",
        "dist/server.js",
    ] {
        add(name, "module");
    }
    bytes.extend_from_slice(b"PK\x01\x02");
    bytes.resize(asset["size_bytes"].as_u64().unwrap() as usize, 0);
    bytes
}

#[test]
fn install_verifies_zip_identity_and_digest_before_using_or_repairing_the_cache() {
    let (m, params) = fixture();
    let root = m.layout().resources();
    let file = root.join("adapters/pi.zip");
    let asset = &params["asset"];
    let install = || acquire_bundled(&m, &root, &m.data, &params, true);
    let verify = || acquire_selected(&m, &m.data, "pi", false, None, Some(asset), |_, _| Ok(()));
    let digest = asset["sha256"].as_str().unwrap();
    let publish = |agent| {
        let bytes = package(asset, agent);
        fs::write(&file, &bytes).unwrap();
        m.digests.borrow_mut().push((bytes, digest.into()));
    };
    publish("dsh");
    assert_eq!(install(), Err("invalid_package"));
    assert_eq!(verify(), Err("not_installed"));
    publish("pi");
    let installed = install().unwrap();
    assert_eq!(installed["adapter_version"], asset["version"]);
    assert_eq!(verify().unwrap(), installed);
    let mut damaged = fs::read(&file).unwrap();
    damaged[10] ^= 1;
    fs::write(&file, damaged).unwrap();
    assert_eq!(install(), Err("invalid_package"));
    assert_eq!(verify().unwrap(), installed);
    let extra = m.data.join("adapters").join(digest).join("extra.js");
    fs::write(&extra, b"unexpected").unwrap();
    assert_eq!(verify(), Err("invalid_package"));
    publish("pi");
    assert_eq!(install().unwrap(), installed);
    assert!(!extra.exists());
    assert_eq!(verify().unwrap(), installed);
}

#[test]
fn offline_install_cannot_bypass_the_picker_with_a_bundled_flag() {
    let (m, mut params) = fixture();
    params["offline"] = json!(true);
    m.queue([
        ready(),
        Some(request("bundle", "adapter.install", params)),
        shutdown(),
    ]);
    run(&m, &m.layout()).unwrap();
    assert!(
        m.trace
            .replies
            .borrow()
            .iter()
            .any(|r| matches!(r,Frame::Error{id,code} if id=="bundle" && code=="picker_required"))
    );
}
