use crate::{WINDOWS_ARCH, WINDOWS_MACHINE};
const OTHER: &str = if cfg!(target_arch = "aarch64") {
    "x64"
} else {
    "arm64"
};
const OTHER_MACHINE: u16 = if cfg!(target_arch = "aarch64") {
    0x8664
} else {
    0xaa64
};

use super::*;
use crate::{
    ipc::Frame,
    layout::Layout,
    platform::{FileIdentity, Instance, OwnedService},
};
use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::{self, Cursor},
};
use tempfile::TempDir;

#[test]
fn path_limits_count_windows_units_instead_of_utf8_bytes() {
    assert!(valid_path_length(&"工作区".repeat(500)));
    assert!(valid_path_length(&"a".repeat(32_760)));
    assert!(!valid_path_length(&"🧭".repeat(16_381)));
}

struct Fixture {
    root: TempDir,
    registered: Vec<PathBuf>,
}

impl Fixture {
    fn new() -> Self {
        let temp = env::temp_dir();
        #[cfg(windows)]
        let temp = paths::from_os(&temp).unwrap();
        Self {
            root: tempfile::tempdir_in(temp).unwrap(),
            registered: Vec::new(),
        }
    }

    // Give each named folder its own directory without mutating process
    // environment variables or consulting the developer's Start Menu.
    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name).components().collect()
    }

    // Test paths are explicitly supplied by the fixture. On Windows TEMP
    // itself can be a WSL share. Never widen automatic production discovery.
    fn scope(&self) -> Scope<'_> {
        Scope::selected(self.root.path()).unwrap()
    }

    fn find(&self, id: &str, dirs: &[PathBuf], manual: Option<&Path>) -> Vec<Value> {
        let location = |s: &str| self.path(s);
        let mut scanner = Scanner {
            platform: self,
            scope: self.scope(),
            location: &location,
            found: BTreeMap::new(),
            manual,
        };
        let rule = SESSION_RULES
            .iter()
            .map(|raw| serde_json::from_str::<Value>(raw).unwrap())
            .find(|rule| rule["agent_id"] == id)
            .unwrap();
        scanner.session_rule(&rule, dirs);
        scanner.found.into_values().collect()
    }

    fn expect(&self, rows: &[Value], kind: &str, entry: &Path) {
        assert_eq!(rows.len(), 1, "{rows:?}");
        let row = &rows[0];
        assert_eq!(row["kind"], kind);
        assert_eq!(row["qualification"], "unverified");
        let saved = Path::new(row["entry_path"].as_str().unwrap());
        assert_eq!(saved.canonicalize().unwrap(), entry.canonicalize().unwrap());
        // The connection service rechecks both the ID and the exact saved path.
        let again = self.find(row["agent_id"].as_str().unwrap(), &[], Some(saved));
        assert_eq!(again.len(), 1, "{again:?}");
        assert_eq!(again[0]["installation_id"], row["installation_id"]);
        assert_eq!(again[0]["entry_path"], row["entry_path"]);
        assert_eq!(again[0]["kind"], row["kind"]);
        assert_eq!(again[0]["version"], row["version"]);
        assert_eq!(again[0]["manual"], true);
    }
}

impl DesktopPlatform for Fixture {
    type Guard = ();
    type Service = Self;

    fn worker() -> io::Result<Self> {
        unreachable!()
    }
    fn user_data_dir(&self) -> io::Result<PathBuf> {
        unreachable!()
    }
    fn file_identity(&self, path: &Path) -> io::Result<FileIdentity> {
        let mut hash = DefaultHasher::new();
        path.canonicalize()?.hash(&mut hash);
        Ok(FileIdentity {
            volume: 17,
            file: u128::from(hash.finish()).to_le_bytes(),
        })
    }
    fn sha256(&self, data: &[u8]) -> io::Result<String> {
        // Stand-in for the platform digest, like the synthetic file ID above.
        let mut hash = DefaultHasher::new();
        data.hash(&mut hash);
        Ok(format!("{:016x}", hash.finish()).repeat(4))
    }
    fn system_paths(&self, source: &Value) -> Vec<PathBuf> {
        assert_eq!(source["type"], "app_paths");
        self.registered
            .iter()
            .filter(|p| same(p, source["name"].as_str().unwrap()))
            .cloned()
            .collect()
    }
    fn acquire_instance(&self) -> io::Result<Instance<()>> {
        unreachable!()
    }
    fn open_window(
        &self,
        _: &Layout,
        _: &mut Self,
        _: &crate::platform::WindowLaunch,
    ) -> io::Result<crate::platform::WindowWake<'_>> {
        unreachable!()
    }
    fn spawn_owned(&self, _: (), _: &Layout, _: &str, _: &str) -> io::Result<Self> {
        unreachable!()
    }
}

impl OwnedService for Fixture {
    fn receive(&mut self, _: bool, _: &mut dyn FnMut()) -> io::Result<Frame> {
        unreachable!()
    }
    fn send(&mut self, _: &Frame) -> io::Result<()> {
        unreachable!()
    }
    fn finish(self) -> io::Result<()> {
        unreachable!()
    }
}

fn put(file: &Path, bytes: impl AsRef<[u8]>) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, bytes).unwrap();
}

// Header bytes only. The fixtures contain no executable instructions.
fn pe(machine: u16, subsystem: u16) -> Vec<u8> {
    let mut data = vec![0; 512];
    data[..2].copy_from_slice(b"MZ");
    data[60..64].copy_from_slice(&128_u32.to_le_bytes());
    let header = &mut data[128..];
    header[..4].copy_from_slice(b"PE\0\0");
    header[4..6].copy_from_slice(&machine.to_le_bytes());
    header[20..22].copy_from_slice(&240_u16.to_le_bytes());
    header[22..24].copy_from_slice(&2_u16.to_le_bytes());
    header[24..26].copy_from_slice(&0x20b_u16.to_le_bytes());
    header[92..94].copy_from_slice(&subsystem.to_le_bytes());
    data
}

fn cli(file: &Path) {
    put(file, pe(WINDOWS_MACHINE, 3));
}

fn zcode_meta(root: &Path, platform: &str) {
    let data = json!({
        "runtime": "electron-node", "entry": "zcode.cjs", "platform": platform,
        "source": "apps/zcode-cli/packages/cli/dist/zcode.cjs"
    });
    put(
        &root.join("resources/glm/.node-bundle-meta.json"),
        data.to_string(),
    );
}

fn package(root: &Path, name: &str, command: &str, bin: &str) {
    let data = json!({"name": name, "version": "1.2.3", "bin": {(command): bin}});
    put(&root.join("package.json"), data.to_string());
    put(&root.join(bin), "// not executed");
}

#[test]
fn desktop_registration_resolves_cli_on_custom_install_volume() {
    let mut f = Fixture::new();
    let root = f.path("custom location/智谱");
    let gui = root.join("ZCode.exe");
    let script = root.join("resources/glm/zcode.cjs");
    f.registered.push(gui.clone());
    put(&gui, pe(WINDOWS_MACHINE, 2));
    assert!(f.find("zcode", &[], Some(&gui)).is_empty());
    put(&script, "// not executed");
    assert!(f.find("zcode", &[], Some(&script)).is_empty());
    zcode_meta(&root, &format!("win32-{OTHER}"));
    assert!(f.find("zcode", &[], None).is_empty());
    zcode_meta(&root, &format!("win32-{WINDOWS_ARCH}"));
    let rows = f.find("zcode", &[], None);
    f.expect(&rows, "managed_package", &script);
    assert_eq!(rows[0]["package_root"], json!(root));
    f.expect(
        &f.find("zcode", &[], Some(&gui)),
        "managed_package",
        &script,
    );
    let orphan = f.path("other/resources/glm/zcode.cjs");
    put(&orphan, "// not an installation");
    assert!(f.find("zcode", &[], Some(&orphan)).is_empty());
}

#[test]
fn desktop_sidecars_never_return_the_gui() {
    let mut f = Fixture::new();
    for (id, desktop, relative) in [
        ("opencode", "OpenCode.exe", "resources/opencode-cli.exe"),
        ("qoder", "QoderWork.exe", "resources/bin/qodercli.exe"),
    ] {
        let root = f.path(id);
        let gui = root.join(desktop);
        put(&gui, pe(WINDOWS_MACHINE, 2));
        f.registered.push(gui);
        let entry = root.join(relative);
        cli(&entry);
        f.expect(&f.find(id, &[root], None), "native", &entry);
    }
}

#[test]
fn native_scan_filters_architecture_subsystem_and_generic_aliases() {
    let f = Fixture::new();
    let dir = f.path("bin");
    let file = dir.join("hermes.exe");
    cli(&file);
    assert!(f.find("hermes", &[], Some(&file)).is_empty());
    let repo = f.path("hermes-agent");
    put(&repo.join("hermes_cli/main.py"), "# package marker");
    let manifest = repo.join("pyproject.toml");
    let project = r#"[project]
name = "hermes-agent"
version = "1.0.6"
[project.scripts]
hermes = "hermes_cli.main:main"
"#;
    put(&manifest, project.replace("hermes_cli.main", "other.main"));
    assert!(f.find("hermes", &[], Some(&file)).is_empty());
    put(&manifest, project);
    for invalid in [pe(OTHER_MACHINE, 3), pe(WINDOWS_MACHINE, 2), b"MZ".to_vec()] {
        put(&file, invalid);
        assert!(f.find("hermes", &[], Some(&file)).is_empty());
    }
    cli(&file);
    let rows = f.find("hermes", std::slice::from_ref(&dir), None);
    f.expect(&rows, "native", &file);
    let venv = repo.join("venv/Scripts/hermes.exe");
    cli(&venv);
    f.expect(&f.find("hermes", &[], Some(&venv)), "native", &venv);
    let exact = repo.join(".hermes/bin/hermes.exe");
    cli(&exact);
    f.expect(&f.find("hermes", &[], Some(&exact)), "native", &exact);
    f.expect(
        &f.find("hermes", &[repo.join(".hermes/bin")], None),
        "native",
        &exact,
    );
    let other = repo.join(".hermes/hermes-agent");
    put(&other.join("pyproject.toml"), project);
    put(
        &other.join("hermes_cli/main.py"),
        "# ambiguous second checkout",
    );
    assert!(f.find("hermes", &[], Some(&exact)).is_empty());
    let convenience = f.path("~/.hermes/bin/hermes.exe");
    cli(&convenience);
    let checkout = f.path("~/.hermes/hermes-agent");
    put(&checkout.join("pyproject.toml"), project);
    put(&checkout.join("hermes_cli/main.py"), "# home checkout");
    f.expect(
        &f.find("hermes", &[], Some(&convenience)),
        "native",
        &convenience,
    );
    for (id, name) in [
        ("cursor", "agent.exe"),
        ("cursor", "cursor.exe"),
        ("cline", "cline.cmd"),
        ("qoder", "qoder.exe"),
        ("copilot", "_npx/bin/copilot.exe"),
        ("kilo", "shims/kilo.exe"),
        ("kilo", "Volta/bin/kilo.exe"),
    ] {
        let path = dir.join(name);
        cli(&path);
        assert!(f.find(id, &[], Some(&path)).is_empty(), "{name}");
    }
}

#[test]
fn winget_and_path_merge_by_file_identity() {
    let f = Fixture::new();
    let dir = f.path("${LOCALAPPDATA}/Microsoft/WinGet/Packages/GitHub.Copilot_vendor/1.0");
    let entry = dir.join("copilot.exe");
    cli(&entry);
    let rows = f.find("copilot", &[dir], None);
    f.expect(&rows, "native", &entry);
    assert_eq!(rows[0]["sources"], json!(["winget", "path"]));
}

#[test]
fn versions_exclude_staged_and_incomplete_updates() {
    let f = Fixture::new();
    let kimi = f.path("~/.kimi-code/versions/v2.10.2/kimi.exe");
    let legacy = f.path("python/Scripts/kimi.exe");
    let mut distlib = pe(WINDOWS_MACHINE, 3);
    distlib.extend_from_slice(b"from kimi_cli import main");
    put(&legacy, distlib);
    assert!(f.find("kimi-code", &[], Some(&legacy)).is_empty());
    cli(&kimi);
    cli(&f.path("~/.kimi-code/versions/current-backup/kimi.exe"));
    cli(&f.path("~/.kimi-code/versions/2.11.0.new/kimi.exe"));
    f.expect(&f.find("kimi-code", &[], None), "native", &kimi);

    let cursor = f.path("${LOCALAPPDATA}/cursor-agent");
    let release = cursor.join("versions/2026.12.23-045d656");
    let entry = release.join("index.js");
    put(&entry, "// not executed");
    assert!(f.find("cursor", &[], None).is_empty());
    cli(&release.join("node.exe"));
    let pending = cursor.join("versions/2026.12.24-1234567.previous");
    put(&pending.join("index.js"), "// not executed");
    cli(&pending.join("node.exe"));
    let shim = cursor.join("agent.cmd");
    put(&shim, "@echo off");
    f.expect(&f.find("cursor", &[], None), "managed_package", &entry);
    f.expect(
        &f.find("cursor", &[], Some(&shim)),
        "managed_package",
        &entry,
    );
    let unrelated = f.path("project/index.js");
    put(&unrelated, "// not an installation");
    assert!(f.find("cursor", &[], Some(&unrelated)).is_empty());
}

#[cfg(unix)]
#[test]
fn cursor_relocation_preserves_the_installer_boundary() {
    use std::os::unix::fs::symlink;

    let f = Fixture::new();
    let tag = "2026.12.23-045d656";
    let install = f.path("moved");
    let release = install.join("versions").join(tag);
    put(&install.join("agent.cmd"), "not executed");
    put(&release.join("index.js"), "// CLI");
    cli(&release.join("node.exe"));

    let alias = f.path("cursor-agent");
    symlink(&install, &alias).unwrap();
    let saved = alias.join("versions").join(tag).join("index.js");
    for picked in [alias.join("agent.cmd"), saved.clone()] {
        let rows = scan(&f, Some(&picked));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["agent_id"], "cursor");
        assert_eq!(rows[0]["entry_path"], json!(saved));
    }

    for child in ["versions", "versions/2026.12.23-045d656"] {
        let root = f.path(child).join("cursor-agent");
        let link = root.join(child);
        let shim = root.join("agent.cmd");
        put(&shim, "not executed");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        symlink(install.join(child), link).unwrap();
        let entry = root.join("versions").join(tag).join("index.js");
        assert!(scan(&f, Some(&shim)).is_empty());
        assert!(scan(&f, Some(&entry)).is_empty());
    }
}

#[test]
fn npm_selection_returns_owned_js_even_for_an_untrusted_shim() {
    let f = Fixture::new();
    for (id, pkg, command, bin) in [
        (
            "kimi-code",
            "@moonshot-ai/kimi-code",
            "kimi",
            "dist/main.mjs",
        ),
        (
            "qoder",
            "@qoder-ai/qodercli",
            "qodercli",
            "bundle/qodercli.js",
        ),
        (
            "qoder",
            "@qodercn-ai/qoderclicn",
            "qoderclicn",
            "bundle/qoderclicn.js",
        ),
        ("minimax-code", "@minimax-ai/code", "mcode", "cli.js"),
    ] {
        let prefix = f.path(command);
        let root = prefix.join("node_modules").join(pkg);
        let entry = root.join(bin);
        let shim = prefix.join(format!("{command}.cmd"));
        put(&shim, "untrusted shim text, never interpreted");
        assert!(f.find(id, &[], Some(&shim)).is_empty());
        package(&root, pkg, command, &format!("./{bin}"));
        let rows = f.find(id, std::slice::from_ref(&prefix), None);
        f.expect(&rows, "npm", &entry);
        assert_eq!(rows[0]["version"], "1.2.3");
        let local = prefix.join(format!("node_modules/.bin/{command}.ps1"));
        put(&local, "untrusted PowerShell text");
        for selected in [shim, local, root.join("package.json")] {
            f.expect(&f.find(id, &[], Some(&selected)), "npm", &entry);
        }
    }
}

#[test]
fn qoder_aliases_select_one_edition_and_share_the_agent_id() {
    let f = Fixture::new();
    let prefix = f.path("npm");
    for (scope, key, alias) in [
        ("qoder-ai", "qodercli", "qoder"),
        ("qodercn-ai", "qoderclicn", "qodercn"),
    ] {
        let name = format!("@{scope}/{key}");
        let root = prefix.join("node_modules").join(&name);
        let bin = format!("bundle/{key}.js");
        let data = json!({
            "name": name, "version":"1.2.5",
            "bin": {(key): bin, (alias): format!("bundle/{alias}-npm-dispatcher.cjs")}
        });
        put(&root.join("package.json"), data.to_string());
        put(&root.join(&bin), "// cli");
        let shim = prefix.join(format!("{alias}.cmd"));
        put(&shim, "not executed");
        f.expect(&f.find("qoder", &[], Some(&shim)), "npm", &root.join(&bin));
    }
    let rows = f.find("qoder", &[prefix], None);
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["agent_id"] == "qoder"));
}

#[test]
fn altered_bin_wrong_owner_and_npx_cache_cannot_supply_an_entry() {
    let f = Fixture::new();
    let prefix = f.path("npm");
    let pkg = "@moonshot-ai/kimi-code";
    let root = prefix.join("node_modules").join(pkg);
    let file = root.join("dist/main.mjs");
    put(&file, "// not executed");
    let manifest = root.join("package.json");
    for mut value in [
        json!({"name":"unrelated","bin":{"kimi":"dist/main.mjs"}}),
        json!({"name":pkg,"bin":{"other":"dist/main.mjs"}}),
        json!({"name":pkg,"bin":{"kimi":"../other.js"}}),
        json!({"name":pkg,"bin":{"kimi":"./dist/../dist/main.mjs"}}),
        json!({"name":pkg,"bin":{"kimi":"C:\\other\\main.mjs"}}),
    ] {
        value["version"] = json!("2.10.2");
        put(&manifest, value.to_string());
        assert!(f.find("kimi-code", &[], Some(&file)).is_empty());
    }
    let mut data = json!({"name":pkg, "bin":{"kimi":"dist/main.mjs"}});
    for bad in [
        "",
        "2.1",
        "2.1.0-rc..2",
        "2.1.0-rc_2",
        "2.1.0+build_2",
        "2.1.0+invalid/segment",
    ] {
        data["version"] = json!(bad);
        put(&manifest, data.to_string());
        assert!(f.find("kimi-code", &[], Some(&file)).is_empty());
    }
    data["version"] = json!("2.10.2-rc.1+build.1");
    put(&manifest, data.to_string());
    f.expect(&f.find("kimi-code", &[], Some(&file)), "npm", &file);
    data["padding"] = json!("a".repeat(256 * 1024));
    put(&manifest, data.to_string());
    assert!(f.find("kimi-code", &[prefix], None).is_empty());
    let cached = f.path("_Npx/abcdef/node_modules").join(pkg);
    package(&cached, pkg, "kimi", "dist/main.mjs");
    assert!(
        f.find("kimi-code", &[], Some(&cached.join("dist/main.mjs")))
            .is_empty()
    );
}

#[cfg(unix)]
#[test]
fn npm_entry_cannot_follow_a_symlink_out_of_its_package() {
    let f = Fixture::new();
    let pkg = "@minimax-ai/code";
    let prefix = f.path("npm");
    let root = prefix.join("node_modules").join(pkg);
    let outside = f.path("other/cli.js");
    put(&outside, "// outside the package");
    let meta = json!({"name":pkg,"version":"0.9.2","bin":{"mcode":"cli.js"}});
    put(&root.join("package.json"), meta.to_string());
    std::os::unix::fs::symlink(outside, root.join("cli.js")).unwrap();
    assert!(f.find("minimax-code", &[prefix], None).is_empty());
}

#[test]
fn nested_and_hoisted_npm_pe_entries_need_the_declared_platform_package() {
    let f = Fixture::new();
    for (id, pkg, bin, dep, exe, nested) in [
        (
            "opencode",
            "opencode-ai",
            "bin/opencode",
            (if cfg!(target_arch = "aarch64") {
                "opencode-windows-arm64"
            } else {
                "opencode-windows-x64"
            }),
            "bin/opencode.exe",
            false,
        ),
        (
            "opencode",
            "@opencode/cli",
            "bin/opencode.exe",
            (if cfg!(target_arch = "aarch64") {
                "@opencode/cli-windows-arm64"
            } else {
                "@opencode/cli-windows-x64"
            }),
            "bin/opencode.exe",
            true,
        ),
        (
            "cline",
            "cline",
            "bin/cline",
            (if cfg!(target_arch = "aarch64") {
                "@cline/cli-windows-arm64"
            } else {
                "@cline/cli-windows-x64"
            }),
            "bin/cline.exe",
            false,
        ),
        (
            "kilo",
            "@kilocode/cli",
            "bin/kilo",
            (if cfg!(target_arch = "aarch64") {
                "@kilocode/cli-windows-arm64"
            } else {
                "@kilocode/cli-windows-x64-baseline"
            }),
            "bin/kilo.exe",
            true,
        ),
        (
            "copilot",
            "@github/copilot",
            "npm-loader.js",
            (if cfg!(target_arch = "aarch64") {
                "@github/copilot-win32-arm64"
            } else {
                "@github/copilot-win32-x64"
            }),
            "copilot.exe",
            true,
        ),
    ] {
        let prefix = f.path(dep);
        let modules = prefix.join("node_modules");
        let root = modules.join(pkg);
        let info = json!({
            "name":pkg, "version":"1.2.4", "bin":{(id):bin},
            "optionalDependencies":{(dep):"1.2.3"}
        });
        put(&root.join("package.json"), info.to_string());
        let platform = if nested {
            root.join("node_modules")
        } else {
            modules
        }
        .join(dep);
        let file = platform.join(exe);
        cli(&file);
        let shim = prefix.join(format!("{id}.ps1"));
        put(&shim, "not executed");
        for (owner, version, cpu, os) in [
            ("other", "1.2.3", WINDOWS_ARCH, "win32"),
            (dep, "1.2.4", WINDOWS_ARCH, "win32"),
            (dep, "1.2.3", OTHER, "win32"),
            (dep, "1.2.3", WINDOWS_ARCH, "linux"),
            (dep, "1.2.3", WINDOWS_ARCH, "win32"),
        ] {
            let meta = json!({"name":owner, "version":version, "cpu":[cpu], "os":[os]});
            put(&platform.join("package.json"), meta.to_string());
            let rows = f.find(id, std::slice::from_ref(&prefix), None);
            if owner == dep && version == "1.2.3" && cpu == WINDOWS_ARCH && os == "win32" {
                f.expect(&rows, "npm", &file);
                assert_eq!(rows[0]["version"], version);
                assert_eq!(rows[0]["version_source"], "package.json");
                let selected = f.find(id, &[], Some(&shim));
                f.expect(&selected, "npm", &file);
                assert_eq!(selected[0]["version"], version);
                assert_eq!(
                    Path::new(rows[0]["package_root"].as_str().unwrap()),
                    root.as_path()
                );
            } else {
                assert!(rows.is_empty());
                assert!(f.find(id, &[], Some(&file)).is_empty());
            }
        }
    }
}

#[test]
fn opencode_postinstall_binary_and_copilot_node_fallback_are_revalidated() {
    let f = Fixture::new();
    let prefix = f.path("npm");
    let opencode = prefix.join("node_modules/@opencode/cli");
    let exe = opencode.join("bin/opencode.exe");
    package(&opencode, "@opencode/cli", "opencode", "bin/opencode.exe");
    cli(&exe);
    let copilot = prefix.join("node_modules/@github/copilot");
    package(&copilot, "@github/copilot", "copilot", "npm-loader.js");
    let index = copilot.join("index.js");
    put(&index, "// node fallback");
    assert!(f.find("copilot", &[], Some(&index)).is_empty());
    let legacy = json!({
        "name":"@github/copilot", "version":"0.0.420",
        "bin":{"copilot":"npm-loader.js"}, "files":["index.js", "npm-loader.js"]
    });
    put(&copilot.join("package.json"), legacy.to_string());
    let rows = f.find("opencode", std::slice::from_ref(&prefix), None);
    f.expect(&rows, "npm", &exe);
    assert_eq!(rows[0]["version"], "1.2.3");
    let rows = f.find("copilot", &[prefix], None);
    f.expect(&rows, "npm", &index);
    assert_eq!(rows[0]["version"], "0.0.420");
}

#[test]
fn minimax_current_supersedes_only_the_same_prefix_and_preserves_direct_picks() {
    let f = Fixture::new();
    let prefix = f.path("~/.minimax-code");
    let modules = prefix.join("node_modules");
    let pkg = "@minimax-ai/code";
    let npm = modules.join(pkg);
    let npm_entry = npm.join("cli.js");
    let dispatcher = prefix.join("mcode.cmd");
    put(&dispatcher, "not executed");
    package(&npm, pkg, "mcode", "cli.js");
    let dirs = std::slice::from_ref(&prefix);
    let original = f.find("minimax-code", dirs, None);
    f.expect(&original, "npm", &npm_entry);

    let managed = prefix.join("releases/1.2.3/node_modules").join(pkg);
    let active = managed.join("cli.js");
    package(&managed, pkg, "mcode", "cli.js");
    let current = prefix.join("current");
    put(&current, "1.2.3");
    f.expect(
        &f.find("minimax-code", dirs, None),
        "managed_package",
        &active,
    );
    f.expect(
        &f.find("minimax-code", &[], Some(&dispatcher)),
        "managed_package",
        &active,
    );
    for picked in [npm_entry.clone(), npm.join("package.json")] {
        let rows = f.find("minimax-code", &[], Some(&picked));
        f.expect(&rows, "npm", &npm_entry);
        assert_eq!(rows[0]["installation_id"], original[0]["installation_id"]);
    }

    let other = f.path("independent npm");
    let other_root = other.join("node_modules").join(pkg);
    package(&other_root, pkg, "mcode", "cli.js");
    let rows = f.find("minimax-code", &[prefix.clone(), other], None);
    assert_eq!(rows.len(), 2, "{rows:?}");
    for (kind, path) in [
        ("managed_package", active),
        ("npm", other_root.join("cli.js")),
    ] {
        let row = rows.iter().find(|row| row["kind"] == kind).unwrap();
        f.expect(std::slice::from_ref(row), kind, &path);
    }

    // A damaged pointer must not silently switch a dispatcher to the old npm copy.
    put(&current, "1.2.4");
    assert!(f.find("minimax-code", dirs, None).is_empty());
    assert!(f.find("minimax-code", &[], Some(&dispatcher)).is_empty());
    f.expect(
        &f.find("minimax-code", &[], Some(&npm_entry)),
        "npm",
        &npm_entry,
    );
}

#[test]
fn minimax_configured_npm_prefix_and_local_bin_follow_the_current_release() {
    for base in [
        "${NPM_CONFIG_PREFIX}",
        "${BUN_INSTALL}/install/global",
        "custom",
    ] {
        let f = Fixture::new();
        let prefix = f.path(base);
        let modules = prefix.join("node_modules");
        let pkg = "@minimax-ai/code";
        package(&modules.join(pkg), pkg, "mcode", "cli.js");
        let root = prefix.join("releases/1.2.3/node_modules").join(pkg);
        package(&root, pkg, "mcode", "cli.js");
        put(&prefix.join("current"), "1.2.3");
        let mut dirs = Vec::new();
        if base == "custom" {
            let bin = modules.join(".bin");
            let shim = bin.join("mcode.ps1");
            put(&shim, "not executed");
            f.expect(
                &f.find("minimax-code", &[], Some(&shim)),
                "managed_package",
                &root.join("cli.js"),
            );
            dirs.push(bin);
        }
        f.expect(
            &f.find("minimax-code", &dirs, None),
            "managed_package",
            &root.join("cli.js"),
        );
    }
}

#[test]
fn managed_minimax_follows_only_the_current_release() {
    let f = Fixture::new();
    let prefix = f.path("~/.minimax-code");
    let current = prefix.join("current");
    let shim = prefix.join("mcode.cmd");
    put(&shim, "not executed");
    let pkg = "@minimax-ai/code";
    let root = prefix.join("releases/1.2.3/node_modules").join(pkg);
    let entry = root.join("cli.js");
    package(&root, pkg, "mcode", "cli.js");
    put(&current, "1.2.3\r\n");
    f.expect(
        &f.find("minimax-code", &[], None),
        "managed_package",
        &entry,
    );
    f.expect(
        &f.find("minimax-code", &[], Some(&shim)),
        "managed_package",
        &entry,
    );
    let repaired = prefix
        .join("releases/1.2.3-repair-1-a/node_modules")
        .join(pkg);
    package(&repaired, pkg, "mcode", "cli.js");
    put(&current, "1.2.3-repair-1-a");
    f.expect(
        &f.find("minimax-code", &[], None),
        "managed_package",
        &repaired.join("cli.js"),
    );
    assert!(f.find("minimax-code", &[], Some(&entry)).is_empty());
    let wrong = prefix.join("releases/1.2.4/node_modules").join(pkg);
    package(&wrong, pkg, "mcode", "cli.js");
    for key in ["1.2.4", "1.2.1/../1.2.3", "..\\1.2.3", "1.2.3:stream", ""] {
        put(&current, key);
        assert!(f.find("minimax-code", &[], None).is_empty());
        assert!(f.find("minimax-code", &[], Some(&entry)).is_empty());
    }

    // Matching directory and manifest text cannot validate an invalid version.
    let key = "1.2.3-rc_1";
    let root = prefix
        .join(format!("releases/{key}/node_modules"))
        .join(pkg);
    let meta = json!({"name":pkg, "version":key, "bin":{"mcode":"cli.js"}});
    put(&root.join("package.json"), meta.to_string());
    let entry = root.join("cli.js");
    put(&entry, "// not executed");
    put(&current, key);
    assert!(f.find("minimax-code", &[], None).is_empty());
    assert!(f.find("minimax-code", &[], Some(&entry)).is_empty());
}

fn shortcut_bytes(target: &Path) -> Vec<u8> {
    let mut link = vec![0; 76];
    link[0] = 76;
    link[4..20].copy_from_slice(&[1, 20, 2, 0, 0, 0, 0, 0, 192, 0, 0, 0, 0, 0, 0, 70]);
    link[20] = 0xa3; // ID list, link info, command-line arguments, Unicode
    link.extend_from_slice(&[2, 0, 0, 0]);
    let mut info = vec![0; 36];
    info[4] = 36;
    info[8] = 1;
    info[28] = 36;
    for unit in target.to_str().unwrap().encode_utf16().chain([0]) {
        info.extend_from_slice(&unit.to_le_bytes());
    }
    let suffix = info.len() as u32;
    info[32..36].copy_from_slice(&suffix.to_le_bytes());
    info.extend_from_slice(&[0, 0]);
    let len = info.len() as u32;
    info[..4].copy_from_slice(&len.to_le_bytes());
    link.extend(info);
    link
}

#[test]
fn start_menu_link_reads_local_unicode_target_only() {
    let f = Fixture::new();
    let root = f.path("应用程序/Custom Install");
    let app = root.join("ZCode.exe");
    let entry = root.join("resources/glm/zcode.cjs");
    put(&app, pe(WINDOWS_MACHINE, 2));
    put(&entry, "// not executed");
    zcode_meta(&root, &format!("win32-{WINDOWS_ARCH}"));
    let mut link = shortcut_bytes(&app);
    let end = link.len();
    link.extend_from_slice(b"ignored command line data");
    let mut reader = Cursor::new(&link);
    assert_eq!(shortcut::target(f.scope(), &mut reader), Some(app));
    assert_eq!(reader.position() as usize, end);
    let menu = f.path("${APPDATA}/Microsoft/Windows/Start Menu/Programs/ZCode.lnk");
    put(&menu, &link);
    f.expect(&f.find("zcode", &[], None), "managed_package", &entry);

    for bad in [0, 20, 75, 81, end - 1] {
        assert!(shortcut::target(f.scope(), Cursor::new(&link[..bad])).is_none());
    }
    link[80 + 8] = 2; // network link instead of a local volume
    assert!(shortcut::target(f.scope(), Cursor::new(&link)).is_none());
    link[80 + 8] = 1;
    link[80 + 28..80 + 32].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(shortcut::target(f.scope(), Cursor::new(&link)).is_none());
}

#[test]
fn qoder_dispatcher_uses_the_active_copy_instead_of_retained_downloads() {
    let f = Fixture::new();
    for (home, command, alias) in [
        ("~/.qoder", "qodercli", "qoder"),
        ("~/.qoder-cn", "qoderclicn", "qodercn"),
    ] {
        let root = f.path(home);
        let bin = root.join("bin").join(command);
        let retained = bin.join(format!("{command}-1.2.10.exe"));
        let active = bin.join(format!("{command}.exe"));
        let shim = root.join("entry").join(format!("{alias}.cmd"));
        put(&shim, "not executed");
        let other = if command == "qodercli" {
            "qoderclicn.exe"
        } else {
            "qodercli.exe"
        };
        let wrong = bin.join(other);
        cli(&wrong);
        assert!(scan(&f, Some(&wrong)).is_empty());
        cli(&retained);
        put(&bin.join("version.txt"), "1.2.10");
        assert!(f.find("qoder", &[], Some(&shim)).is_empty());
        f.expect(&f.find("qoder", &[], Some(&retained)), "native", &retained);
        put(&active, pe(OTHER_MACHINE, 3));
        assert!(f.find("qoder", &[], Some(&shim)).is_empty());
        cli(&active);
        f.expect(&f.find("qoder", &[], Some(&shim)), "native", &active);
        f.expect(&f.find("qoder", &[], Some(&active)), "native", &active);
    }
    let rows = f.find("qoder", &[], None);
    assert_eq!(rows.len(), 2);
    for row in rows {
        let path = Path::new(row["entry_path"].as_str().unwrap());
        assert!(same(path, "qodercli.exe") || same(path, "qoderclicn.exe"));
    }
}

#[cfg(unix)]
#[test]
fn qoder_rollback_keeps_the_stable_path_but_revalidates_its_identity() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    let root = f.path("~/.qoder-cn");
    let bin = root.join("bin/qoderclicn");
    let active = bin.join("qoderclicn.exe");
    let shim = root.join("entry/qodercn.ps1");
    put(&shim, "not executed");
    let old = bin.join("qoderclicn-1.2.9.exe");
    let new = bin.join("qoderclicn-1.2.10.exe");
    cli(&old);
    cli(&new);
    symlink(&old, &active).unwrap();
    let rows = f.find("qoder", std::slice::from_ref(&bin), None);
    f.expect(&rows, "native", &old);
    assert_eq!(rows[0]["entry_path"], json!(active));
    assert_eq!(scan(&f, Some(&shim))[0]["entry_path"], json!(active));
    fs::remove_file(&active).unwrap();
    symlink(&new, &active).unwrap();
    let updated = scan(&f, Some(&active));
    assert_eq!(updated[0]["entry_path"], json!(active));
    assert_ne!(updated[0]["installation_id"], rows[0]["installation_id"]);
    for wrong in [
        bin.join("qodercli-1.2.9.exe"),
        bin.join("qoderclicn-1.2.10.backup.exe"),
        f.path("other/qoderclicn-1.2.9.exe"),
        f.path("other/qoderclicn.exe"),
    ] {
        fs::remove_file(&active).unwrap();
        cli(&wrong);
        symlink(wrong, &active).unwrap();
        assert!(scan(&f, Some(&active)).is_empty());
        assert!(scan(&f, Some(&shim)).is_empty());
    }
}

#[cfg(unix)]
#[test]
fn aliased_home_keeps_versioned_installations_recheckable() {
    let f = Fixture::new();
    let profile = f.path("profiles/active user");
    fs::create_dir_all(&profile).unwrap();
    std::os::unix::fs::symlink(&profile, f.path("~")).unwrap();
    let kimi = f.path("~/.kimi-code/bin/kimi-2.10.2.exe");
    let qoder = f.path("~/.qoder/bin/qodercli/qodercli.exe");
    cli(&kimi);
    cli(&qoder);
    f.expect(&f.find("kimi-code", &[], None), "native", &kimi);
    f.expect(&f.find("qoder", &[], None), "native", &qoder);
    let other = f.path("downloads/kimi-2.10.2.exe");
    cli(&other);
    assert!(f.find("kimi-code", &[], Some(&other)).is_empty());
}

#[test]
fn kimi_named_versions_are_scoped_to_the_installer() {
    let f = Fixture::new();
    let entry = f.path("~/.kimi-code/bin/kimi-2.10.2.exe");
    cli(&entry);
    cli(&f.path("~/.kimi-code/bin/kimi-2.10.3.bak.exe"));
    f.expect(&f.find("kimi-code", &[], None), "native", &entry);
    let unrelated = f.path("downloads/kimi-2.10.2.exe");
    cli(&unrelated);
    assert!(f.find("kimi-code", &[], Some(&unrelated)).is_empty());
}

#[test]
fn local_ansi_shortcut_without_id_list_uses_the_path_suffix() {
    // LinkInfo's 28-byte header is common for an all-ASCII install path.
    let root = if cfg!(windows) {
        r"C:\Apps\ZCode\"
    } else {
        "/Apps/ZCode/"
    };
    let mut bytes = shortcut_bytes(Path::new("unused"));
    bytes.truncate(76);
    bytes[20] = 2;
    let mut info = vec![0; 28];
    info[4] = 28;
    info[8] = 1;
    info[16] = 28;
    info.extend_from_slice(root.as_bytes());
    info.push(0);
    let suffix = info.len() as u32;
    info[24..28].copy_from_slice(&suffix.to_le_bytes());
    info.extend_from_slice(b"ZCode.exe\0");
    let len = info.len() as u32;
    info[..4].copy_from_slice(&len.to_le_bytes());
    bytes.extend(info);
    assert_eq!(
        shortcut::target(Scope::Local, Cursor::new(&bytes)),
        Some(Path::new(root).join("ZCode.exe"))
    );
}

#[test]
fn automatic_shortcuts_cannot_authorize_network_installs() {
    let local_drive = |path: &Path| path.starts_with(r"C:\");
    let batch = paths::Batch::new(&local_drive);
    let automatic = Scope::Automatic(&batch);
    for target in [
        r"\\files\tools\ZCode.exe",
        r"\\wsl.localhost\Ubuntu\opt\ZCode.exe",
    ] {
        let link = shortcut_bytes(Path::new(target));
        assert!(shortcut::target(automatic, Cursor::new(link)).is_none());
    }
    #[cfg(windows)]
    {
        let mapped = shortcut_bytes(Path::new(r"Z:\tools\ZCode.exe"));
        assert!(shortcut::target(automatic, Cursor::new(mapped)).is_none());
        let local = Path::new(r"C:\tools\ZCode.exe");
        let link = shortcut_bytes(local);
        assert_eq!(
            shortcut::target(automatic, Cursor::new(link)).as_deref(),
            Some(local)
        );
    }
}

#[test]
fn network_file_ids_are_namespaced_without_disclosing_the_server() {
    let platform = Fixture::new();
    let file = "ab".repeat(16);
    let key = |path: &str| {
        Scope::selected(Path::new(path))
            .unwrap()
            .installation_id(&platform, "kimi-code", 42, &file)
            .unwrap()
    };
    let remote = key(r"\\files\tools\kimi.exe");
    let local = Scope::Local
        .installation_id(&platform, "kimi-code", 42, &file)
        .unwrap();
    assert_eq!(local, format!("kimi-code-000000000000002a-{file}"));
    assert_ne!(remote, local);
    assert_eq!(remote, key(r"\\FILES\Tools\alias\kimi.exe"));
    assert_ne!(remote, key(r"\\other\tools\kimi.exe"));
    assert_ne!(remote, key(r"\\files\other\kimi.exe"));
    assert_ne!(
        key(r"\\wsl$\Ubuntu\kimi.exe"),
        key(r"\\wsl$\Debian\kimi.exe")
    );
    assert!(remote.len() <= 120 && !remote.contains("files") && !remote.contains("tools"));
    assert!(
        Scope::selected(Path::new(r"\\files\tools\kimi.exe"))
            .unwrap()
            .installation_id(&platform, "kimi-code", 42, &"00".repeat(16))
            .is_none()
    );
}

// Exercise the public picker and remembered-entry route, including the
// production template resolver. No PATH, registry or user profile fixtures.
fn selected_installations(f: &Fixture) {
    let expect = |picked: &Path, id: &str, kind: &str, entry: &Path| {
        let rows = scan(f, Some(picked));
        assert_eq!(rows.len(), 1, "{picked:?}: {rows:?}");
        let row = &rows[0];
        assert_eq!(row["agent_id"], id);
        assert_eq!(row["kind"], kind);
        assert_eq!(row["manual"], true);
        assert_eq!(row["qualification"], "unverified");
        let saved = Path::new(row["entry_path"].as_str().unwrap());
        assert_eq!(saved.canonicalize().unwrap(), entry.canonicalize().unwrap());
        assert!(!saved.to_str().unwrap().starts_with(r"\\?\"));
        let again = scan(f, Some(saved));
        assert_eq!(again.len(), 1, "{again:?}");
        for field in [
            "installation_id",
            "entry_path",
            "package_root",
            "kind",
            "file_identity",
        ] {
            assert_eq!(again[0][field], row[field], "{field}");
        }
        if matches!(f.scope(), Scope::Share(_)) {
            assert!(row["installation_id"].as_str().unwrap().contains("-unc-"));
            assert!(!Scope::Local.allows(saved));
        }
    };
    let native = f.path("工具 目录/copilot.exe");
    cli(&native);
    expect(&native, "copilot", "native", &native);
    for invalid in [pe(OTHER_MACHINE, 3), pe(WINDOWS_MACHINE, 2), b"MZ".to_vec()] {
        put(&native, invalid);
        assert!(scan(f, Some(&native)).is_empty());
    }

    let shim = f.path("npm/kimi.cmd");
    put(&shim, "never run a shim");
    let root = f.path("npm/node_modules/@moonshot-ai/kimi-code");
    let script = root.join("dist/main.mjs");
    package(&root, "@moonshot-ai/kimi-code", "kimi", "./dist/main.mjs");
    for picked in [shim, root.join("package.json"), script.clone()] {
        expect(&picked, "kimi-code", "npm", &script);
    }
    put(
        &root.join("package.json"),
        r#"{"name":"other","version":"1.2.3","bin":{"kimi":"dist/main.mjs"}}"#,
    );
    assert!(scan(f, Some(&script)).is_empty());

    let desktop = f.path("桌面/ZCode");
    let exe = desktop.join("ZCode.exe");
    let script = desktop.join("resources/glm/zcode.cjs");
    put(&exe, pe(WINDOWS_MACHINE, 2));
    put(&script, "// bundled CLI");
    zcode_meta(&desktop, &format!("win32-{WINDOWS_ARCH}"));
    expect(&exe, "zcode", "managed_package", &script);

    let shim = f.path("npm/dsh.cmd");
    put(&shim, "never run a shim");
    let dsh = f.path("npm/node_modules/@deepseek-ai/dsh");
    put(
        &dsh.join("package.json"),
        r#"{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.5","bin":{"dsh":"lib/bin.js"},"engines":{"node":">=24.9.0"}}"#,
    );
    let script = dsh.join("lib").join("bin.js");
    put(&script, "// CLI");
    expect(&shim, "dsh", "npm", &script);
    if matches!(f.scope(), Scope::Local) {
        assert_eq!(scan(f, Some(&script))[0]["entry_path"], json!(script));
    }

    // The same relocated installation must work from a drive and a share,
    // including a second scan using the saved script rather than the shim.
    let cursor = f.path("Programs/cursor-agent");
    let cursor_shim = cursor.join("cursor-agent.cmd");
    let release = cursor.join("versions/2026.12.23-045d656");
    let cursor_script = release.join("index.js");
    put(&cursor_shim, "not executed");
    put(&cursor_script, "// CLI");
    assert!(scan(f, Some(&cursor_shim)).is_empty());
    assert!(scan(f, Some(&cursor_script)).is_empty());
    cli(&release.join("node.exe"));
    expect(&cursor_shim, "cursor", "managed_package", &cursor_script);
    expect(&cursor_script, "cursor", "managed_package", &cursor_script);
    for other in [
        f.path("Programs/other/versions/2026.12.23-045d656"),
        cursor.join("backup/versions/2026.12.23-045d656"),
        cursor.join("versions/2026.12.23-045d656.previous"),
    ] {
        let script = other.join("index.js");
        put(&script, "// unrelated");
        cli(&other.join("node.exe"));
        assert!(scan(f, Some(&script)).is_empty(), "{script:?}");
    }
    let unrelated = cursor.join("backup/agent.cmd");
    put(&unrelated, "not executed");
    assert!(scan(f, Some(&unrelated)).is_empty());

    if matches!(f.scope(), Scope::Share(_)) {
        let version = f.path("profile/.kimi-code/bin/kimi-2.10.2.exe");
        cli(&version);
        expect(&version, "kimi-code", "native", &version);

        let repo = f.path("checkout");
        let hermes = repo.join(".hermes/bin/hermes.exe");
        cli(&hermes);
        put(&repo.join("hermes_cli/main.py"), "# launcher");
        put(
            &repo.join("pyproject.toml"),
            "[project]\nname='hermes-agent'\nversion='1.0.6'\n[project.scripts]\nhermes='hermes_cli.main:main'\n",
        );
        expect(&hermes, "hermes", "native", &hermes);

        let edition = f.path("profile/.qoder-cn");
        let shim = edition.join("entry/qodercn.cmd");
        let active = edition.join("bin/qoderclicn/qoderclicn.exe");
        put(&shim, "not executed");
        cli(&active);
        cli(&edition.join("bin/qoderclicn/qoderclicn-1.2.9.exe"));
        expect(&shim, "qoder", "native", &active);

        let prefix = f.path("npm/node_modules");
        let wrapper = prefix.join("cline");
        let dep = format!("@cline/cli-windows-{WINDOWS_ARCH}");
        let platform = prefix.join(&dep);
        let entry = platform.join("bin/cline.exe");
        let meta = json!({
            "name": "cline", "version": "1.2.3", "bin": {"cline": "bin/cline"},
            "optionalDependencies": {(if cfg!(target_arch = "aarch64") { "@cline/cli-windows-arm64" } else { "@cline/cli-windows-x64" }): "1.2.3"}
        });
        put(&wrapper.join("package.json"), meta.to_string());
        let mut meta = json!({
            "name": (if cfg!(target_arch = "aarch64") { "@cline/cli-windows-arm64" } else { "@cline/cli-windows-x64" }), "version": "1.2.3",
            "os": ["win32"], "cpu": [WINDOWS_ARCH]
        });
        put(&platform.join("package.json"), meta.to_string());
        cli(&entry);
        expect(&entry, "cline", "npm", &entry);
        meta["cpu"] = json!([OTHER]);
        put(&platform.join("package.json"), meta.to_string());
        assert!(scan(f, Some(&entry)).is_empty());

        for unrelated in [
            f.path("npm/other/dsh.cmd"),
            dsh.join("other/lib/bin.js"),
            dsh.join("other/package.json"),
        ] {
            put(&unrelated, "unrelated");
            assert!(scan(f, Some(&unrelated)).is_empty(), "{unrelated:?}");
        }
    }
}

#[test]
fn picked_native_and_js_entries_revalidate_on_local_or_unc_temp() {
    let mut f = Fixture::new();
    selected_installations(&f);

    // Use the same real files as the picker, this time as untrusted PATH,
    // registry, Start Menu and external profile inputs. The test still
    // exercises automatic local discovery on machines with a local TEMP.
    let root = f.path("桌面/ZCode");
    f.registered.push(root.join("ZCode.exe"));
    let menu = f.path("${APPDATA}/Microsoft/Windows/Start Menu/Programs/ZCode.lnk");
    put(&menu, shortcut_bytes(&root.join("ZCode.exe")));
    let profile = f.path("~/.kimi-code/bin/kimi.exe");
    cli(&profile);
    let location = |name: &str| f.path(name);
    let dirs = [f.path("npm"), f.path("工具 目录")];
    let native = dirs[1].join("copilot.exe");
    cli(&native);
    let automatic = |drive: &dyn Fn(&Path) -> bool| {
        let batch = paths::Batch::new(drive);
        let mut scanner = Scanner {
            platform: &f,
            scope: Scope::Automatic(&batch),
            location: &location,
            found: BTreeMap::new(),
            manual: None,
        };
        for raw in SESSION_RULES {
            scanner.session_rule(&serde_json::from_str(raw).unwrap(), &dirs);
        }
        scanner.rule(serde_json::from_str(rule!("dsh.json")).unwrap(), &dirs);
        scanner.found
    };
    // Simulate a mapped volume without mounting a drive or contacting a server.
    assert!(automatic(&|_| false).is_empty());
    assert_eq!(scan(&f, Some(&native))[0]["agent_id"], "copilot");
    let found = automatic(&f.discovery_drive_filter());
    if matches!(f.scope(), Scope::Share(_)) {
        assert!(found.is_empty(), "{found:?}");
    } else {
        for id in ["copilot", "kimi-code", "zcode", "dsh"] {
            assert!(found.values().any(|row| row["agent_id"] == id), "{id}");
        }
    }
}

#[test]
fn overrides_apply_only_to_the_matching_release() {
    let mut engines = json!({"node": ">=24.9.0"});
    let old = json!({"version": "0.2.2-rc.5", "engines": {"node": ">=24.9.0"}});
    let mut next = json!({"version": "0.3.0-rc.5", "engines": {"node": "^24.22.3 || >=26.13.1"}});
    assert!(matches_dsh_engine(&old, &engines));
    assert!(!matches_dsh_engine(&next, &engines));
    engines["node_by_version"] = json!({"0.3.0-rc.5": "^24.22.3 || >=26.13.1"});
    assert!(matches_dsh_engine(&old, &engines));
    assert!(matches_dsh_engine(&next, &engines));
    for version in [json!("0.3.0-rc.4"), json!("0.4.0-alpha.2"), Value::Null] {
        next["version"] = version;
        assert!(!matches_dsh_engine(&next, &engines));
    }
    next["version"] = json!("0.3.0-rc.5");
    next["engines"] = old["engines"].clone();
    assert!(!matches_dsh_engine(&next, &engines));
}

#[test]
fn incomplete_engine_metadata_cannot_match_by_accident() {
    for value in [Value::Null, json!(false), json!(""), json!(["*"])] {
        let meta = json!({"version": "0.3.0-rc.5", "engines": {"node": value}});
        assert!(!matches_dsh_engine(&meta, &json!({"node": value})));
        let malformed = json!({"node": ">=24.9.0", "node_by_version": {"0.3.0-rc.5": value}});
        assert!(!matches_dsh_engine(&meta, &malformed));
    }
}

#[test]
fn dsh_discovery_requires_a_paired_rule_and_an_owned_entry() {
    let fixture = Fixture::new();
    let dir = fixture.path("node_modules/@deepseek-ai/dsh");
    let entry = dir.join("lib/bin.js");
    fs::create_dir_all(entry.parent().unwrap()).unwrap();
    fs::write(&entry, "throw Error('discovery must not execute the CLI')").unwrap();
    let mut rule: Value = serde_json::from_str(rule!("dsh.json")).unwrap();
    let engines = &mut rule["platforms"][0]["identity"]["engines"];
    engines.as_object_mut().unwrap().remove("node_by_version");
    let mut pkg = json!({
        "name":"@deepseek-ai/dsh", "version":"0.3.0-rc.5",
        "bin":{"dsh":"lib/bin.js"}, "engines":{"node":"^24.22.3 || >=26.13.1"}
    });
    let find = |rule: &Value, pkg: &Value| {
        fs::write(dir.join("package.json"), pkg.to_string()).unwrap();
        let mut scanner = Scanner {
            platform: &fixture,
            scope: fixture.scope(),
            location: &|s| fixture.path(s),
            found: BTreeMap::new(),
            manual: Some(&entry),
        };
        scanner.rule(rule.clone(), &[]);
        scanner.found.into_values().collect::<Vec<_>>()
    };
    assert!(find(&rule, &pkg).is_empty());
    rule["platforms"][0]["identity"]["engines"]["node_by_version"] =
        json!({"0.3.0-rc.4":"^24.22.3 || >=26.13.1", "0.3.0-rc.5":"^24.22.3 || >=26.13.1"});
    pkg["version"] = json!("0.4.0-rc.1");
    assert!(find(&rule, &pkg).is_empty());
    rule["platforms"][0]["identity"]["engines"]["node_by_version"]["0.4.0-rc.1"] =
        json!("^24.22.3 || >=26.13.1");
    for version in ["0.3.0-rc.4", "0.3.0-rc.5", "0.4.0-rc.1"] {
        pkg["version"] = json!(version);
        let rows = find(&rule, &pkg);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["version"], version);
        assert_eq!(rows[0]["qualification"], "unverified");
    }
    pkg["bin"]["dsh"] = json!("lib/other.js");
    assert!(find(&rule, &pkg).is_empty());
}
