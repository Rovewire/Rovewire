use super::*;
use std::{
    cell::{Cell, RefCell},
    fs,
};

fn isolated() -> io::Result<Windows> {
    let mut os = Windows::new()?;
    os.sid.push_str(&format!(
        ".test.{}.{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    Ok(os)
}

#[test]
fn instance_guard_publishes_and_releases_wake_pipe() -> io::Result<()> {
    let os = isolated()?;
    assert!(os.user_data_dir()?.ends_with("Rovewire"));
    let name = wide(format!(r"Local\Rovewire.Desktop.Running.{}", os.sid));
    let running = || unsafe { handle(OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, name.as_ptr())) };
    assert_eq!(running().unwrap_err().kind(), io::ErrorKind::NotFound);
    let Instance::Primary(guard) = os.acquire_instance()? else {
        panic!()
    };
    drop(running()?);
    assert!(matches!(os.acquire_instance()?, Instance::Notified));
    drop(running()?);
    drop(guard);
    assert_eq!(running().unwrap_err().kind(), io::ErrorKind::NotFound);
    assert!(matches!(os.acquire_instance()?, Instance::Primary(_)));
    Ok(())
}

#[test]
fn maintenance_blocks_startup_but_the_setup_finish_page_can_launch() -> io::Result<()> {
    let os = isolated()?;
    let name = |purpose| wide(format!(r"Local\Rovewire.Desktop.{purpose}.{}", os.sid));
    let _setup = unsafe { handle(CreateMutexW(&os.security, 0, name("Setup").as_ptr()))? };
    let maintenance =
        unsafe { handle(CreateMutexW(&os.security, 0, name("Maintenance").as_ptr()))? };
    let Err(error) = os.acquire_instance() else {
        panic!("A primary instance must not start during file replacement");
    };
    assert_eq!(error.kind(), io::ErrorKind::WouldBlock);
    let running = unsafe {
        handle(OpenMutexW(
            SYNCHRONIZATION_SYNCHRONIZE,
            0,
            name("Running").as_ptr(),
        ))
    };
    assert_eq!(running.unwrap_err().kind(), io::ErrorKind::NotFound);
    drop(maintenance);
    assert!(matches!(os.acquire_instance()?, Instance::Primary(_)));
    Ok(())
}

struct Harness {
    os: Windows,
    data: PathBuf,
    opens: Cell<u32>,
    descendant: RefCell<Option<OwnedHandle>>,
}

impl DesktopPlatform for Harness {
    fn worker() -> io::Result<Self> {
        Ok(Self {
            os: isolated()?,
            data: std::env::temp_dir(),
            opens: Cell::new(0),
            descendant: RefCell::new(None),
        })
    }
    fn sha256(&self, bytes: &[u8]) -> io::Result<String> {
        self.os.sha256(bytes)
    }
    fn download(&self, url: &str, sink: &mut dyn FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let filename = url.rsplit('/').next().unwrap();
        let (_, version) = filename
            .split_once(&format!(
                "-windows-{}-v",
                rovewire_desktop_launcher::WINDOWS_ARCH
            ))
            .unwrap();
        let version = version.strip_suffix(".zip").unwrap();
        assert_eq!(
            url,
            format!(
                "https://github.com/Rovewire/Rovewire-Adapter/releases/download/v{version}/{filename}"
            )
        );
        let bytes = fs::read(self.data.join(filename))?;
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let server = std::thread::spawn(move || -> io::Result<()> {
            let (mut socket, _) = listener.accept()?;
            let mut buf = [0; 4096];
            assert!(socket.read(&mut buf)? > 0);
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            )?;
            socket.write_all(&bytes)
        });
        let result = capabilities::fetch("127.0.0.1", port, "/", 0, sink);
        let sent = server.join().unwrap();
        result.and(sent)
    }
    type Guard = pipe::Wake;
    type Service = pipe::Service;
    fn user_data_dir(&self) -> io::Result<PathBuf> {
        Ok(self.data.clone())
    }
    fn file_identity(&self, path: &Path) -> io::Result<FileIdentity> {
        self.os.file_identity(path)
    }
    fn acquire_instance(&self) -> io::Result<Instance<Self::Guard>> {
        self.os.acquire_instance()
    }
    fn spawn_owned(
        &self,
        guard: Self::Guard,
        layout: &Layout,
        id: &str,
        token: &str,
    ) -> io::Result<Self::Service> {
        self.os.spawn_owned(guard, layout, id, token)
    }
    fn open_window(
        &self,
        _layout: &Layout,
        _service: &mut Self::Service,
        launch: &WindowLaunch,
    ) -> io::Result<WindowWake<'_>> {
        assert_ne!(launch.endpoint, launch.ticket);
        self.opens.set(self.opens.get() + 1);
        let pid = fs::read_to_string(self.data.join("pid"))?
            .parse::<u32>()
            .unwrap();
        let child = unsafe { handle(OpenProcess(PROCESS_SYNCHRONIZE, 0, pid))? };
        assert_eq!(
            unsafe { WaitForSingleObject(child.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
        self.descendant.replace(Some(child));
        assert!(matches!(self.acquire_instance()?, Instance::Notified));
        Ok(Box::new(|| {
            self.opens.set(self.opens.get() + 1);
            fs::write(self.data.join("woken"), []).unwrap();
        }))
    }
}

// This test host changes only the picker results. Production discovery,
// archive verification, registration and the window use the Windows platform.
struct StagedInputs(Windows);

impl DesktopPlatform for StagedInputs {
    type Guard = pipe::Wake;
    type Service = pipe::Service;

    fn worker() -> io::Result<Self> {
        Ok(Self(Windows::worker()?))
    }
    fn user_data_dir(&self) -> io::Result<PathBuf> {
        self.0.user_data_dir()
    }
    fn file_identity(&self, path: &Path) -> io::Result<FileIdentity> {
        self.0.file_identity(path)
    }
    fn acquire_instance(&self) -> io::Result<Instance<Self::Guard>> {
        self.0.acquire_instance()
    }
    fn spawn_owned(
        &self,
        guard: Self::Guard,
        layout: &Layout,
        id: &str,
        token: &str,
    ) -> io::Result<Self::Service> {
        self.0.spawn_owned(guard, layout, id, token)
    }
    fn open_window(
        &self,
        layout: &Layout,
        service: &mut Self::Service,
        launch: &WindowLaunch,
    ) -> io::Result<WindowWake<'_>> {
        self.0.open_window(layout, service, launch)
    }
    fn system_paths(&self, s: &rovewire_desktop_launcher::platform::Metadata) -> Vec<PathBuf> {
        self.0.system_paths(s)
    }
    fn discovery_drive_filter(&self) -> impl Fn(&Path) -> bool {
        discovery_drives(|root| unsafe { GetDriveTypeW(root.as_ptr()) })
    }
    fn sha256(&self, b: &[u8]) -> io::Result<String> {
        self.0.sha256(b)
    }
    fn download(&self, url: &str, sink: &mut dyn FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
        self.0.download(url, sink)
    }
    fn picker(&self, method: &str) -> io::Result<Option<PathBuf>> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = PathBuf::from(std::env::var_os("ROVEWIRE_TEST_STAGE").unwrap()).join("inputs");
        match method {
            "picker.adapter" => {
                let mut files = fs::read_dir(root)?
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| p.extension().is_some_and(|s| s == "zip") && p.is_file());
                let file = files.next().expect("one offline archive");
                assert!(files.next().is_none());
                Ok(Some(file))
            }
            "picker.workspace" => {
                let i = NEXT.fetch_add(1, Ordering::Relaxed);
                if i >= 2 {
                    return Ok(None);
                }
                let dir = root.join(["Workshop-A", "Workshop-B"][i]);
                fs::create_dir(&dir)?;
                Ok(Some(dir))
            }
            _ => Ok(None),
        }
    }
}

#[test]
#[ignore = "uses an isolated stage with a single offline archive and a dedicated test client"]
fn staged_workbench() -> io::Result<()> {
    staged(true)
}

// Interactive acceptance uses an isolated instance name and a disposable
// native profile. No launch switches or profile overrides enter the binary.
#[test]
#[ignore = "requires an assembled ROVEWIRE_TEST_STAGE and an interactive desktop"]
fn staged_window() -> io::Result<()> {
    staged(false)
}

fn staged(automatic: bool) -> io::Result<()> {
    let program = PathBuf::from(std::env::var_os("ROVEWIRE_TEST_STAGE").expect("staged app"));
    let os = isolated()?;
    // The signed Windows launch contract only permits host state beneath
    // the local application directory. Never use the regular profile itself.
    let base = os.user_data_dir()?;
    fs::create_dir_all(&base)?;
    if !base.symlink_metadata()?.is_dir() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let root = tempfile::Builder::new()
        .prefix("staged-window-")
        .tempdir_in(&base)?;
    let harness = Harness {
        os,
        data: root.path().join("Window profile"),
        opens: Cell::new(0),
        descendant: RefCell::new(None),
    };
    let layout = Layout::resolve(&harness, &program.join("Rovewire.exe"))?;
    // Only the profile path comes from the harness. All interactive workers,
    // including discovery, file pickers and downloads, must use Windows.
    let result = if automatic {
        lifecycle::run_with_removal(&StagedInputs(harness.os), &layout, Some(cache_file))
    } else {
        lifecycle::run_with_removal(&harness.os, &layout, Some(cache_file))
    };
    let log = fs::read_to_string(harness.data.join("logs/service.log")).unwrap_or_default();
    eprintln!("staged gateway ready: {}", log.contains("gateway ready"));
    eprintln!("staged service stopped: {}", log.contains("stopped"));
    eprintln!(
        "staged workbench records: {}",
        harness.data.join("workbench").is_dir()
    );
    result?;
    assert!(log.contains("gateway ready"));
    assert!(log.contains("stopped"));
    Ok(())
}

#[test]
#[ignore = "requires ROVEWIRE_TEST_NODE pointing to a local node.exe"]
fn real_node_auth_wake_and_job_cleanup() -> io::Result<()> {
    let source = std::env::var_os("ROVEWIRE_TEST_NODE").expect("node.exe path");
    let root = tempfile::tempdir()?;
    let program = long_directory(root.path()).join("apps with spaces");
    for dir in ["runtime", "resources", "app", "service"] {
        fs::create_dir_all(program.join(dir))?;
    }
    fs::copy(source, program.join("runtime/node.exe"))?;
    fs::write(
        program.join("service/main.mjs"),
        include_str!("fixture.mjs"),
    )?;
    fs::write(
        program.join("service/layout.mjs"),
        include_str!("../../../shared/service/layout.mjs"),
    )?;
    let exe = program.join("Rovewire.exe");
    fs::write(&exe, [])?;
    fs::write(program.join("app/RovewireWindow.exe"), [])?;
    fs::write(program.join("runtime/rovewire-gateway.exe"), [])?;
    for mode in [
        "shutdown",
        "crash",
        "wrong-token",
        "wrong-pid",
        "early-exit",
    ] {
        let harness = Harness {
            os: isolated()?,
            data: root.path().join(mode),
            opens: Cell::new(0),
            descendant: RefCell::new(None),
        };
        let layout = Layout::resolve(&harness, &exe)?;
        let result = lifecycle::run_with_removal(&harness, &layout, Some(cache_file));
        match mode {
            "wrong-pid" | "wrong-token" => {
                assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
                continue;
            }
            "early-exit" => {
                assert_eq!(result.unwrap_err().kind(), io::ErrorKind::BrokenPipe);
                continue;
            }
            "shutdown" => {
                result?;
                assert!(harness.data.join("acked").exists());
            }
            _ => assert_eq!(result.unwrap_err().kind(), io::ErrorKind::BrokenPipe),
        }
        assert_eq!(harness.opens.get(), 2);
        let child = harness.descendant.into_inner().unwrap();
        assert_eq!(
            unsafe { WaitForSingleObject(child.as_raw_handle(), 5000) },
            WAIT_OBJECT_0
        );
    }
    Ok(())
}

// Each component fits an ordinary volume. The full path exceeds both
// MAX_PATH and the former 1024-byte UTF-8 discovery limit.
fn long_directory(root: &Path) -> PathBuf {
    (0..6).fold(root.to_owned(), |dir, i| {
        dir.join(format!("{}-{i}", "示例 项目".repeat(16)))
    })
}

#[test]
fn discovery_is_read_only_and_skips_unowned_shims() -> io::Result<()> {
    use rovewire_desktop_launcher::discovery::scan;
    let os = isolated()?;
    let tmp = tempfile::tempdir()?;
    let install = long_directory(tmp.path());
    fs::create_dir_all(&install)?;
    let shim = install.join("dsh.cmd");
    fs::write(&shim, "exit 1")?;
    assert!(scan(&os, Some(&shim)).is_empty());
    let pkg = install.join("node_modules/@deepseek-ai/dsh");
    fs::create_dir_all(pkg.join("lib"))?;
    fs::write(pkg.join("lib/bin.js"), "throw Error()")?;
    fs::write(
        pkg.join("package.json"),
        r#"{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.5","bin":{"dsh":"lib/bin.js"},"engines":{"node":">=24.9.0"}}"#,
    )?;
    let rows = scan(&os, Some(&shim));
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0]["installation_id"],
        scan(&os, Some(&pkg.join("lib/bin.js")))[0]["installation_id"]
    );
    let exe = tmp.path().join("codex.exe");
    fs::write(&exe, "invalid")?;
    let alias = tmp.path().join("other/codex.exe");
    fs::create_dir(alias.parent().unwrap())?;
    fs::hard_link(&exe, &alias)?;
    assert_eq!(
        scan(&os, Some(&exe))[0]["installation_id"],
        scan(&os, Some(&alias))[0]["installation_id"]
    );
    Ok(())
}

#[test]
#[ignore = "set ROVEWIRE_TEST_SHARE to a disposable Windows UNC project directory"]
fn network_installation_identity_is_stable_across_rescans() -> io::Result<()> {
    use rovewire_desktop_launcher::discovery::scan;
    let share = PathBuf::from(std::env::var_os("ROVEWIRE_TEST_SHARE").unwrap());
    assert!(share.as_os_str().to_string_lossy().starts_with(r"\\"));
    let dir = tempfile::tempdir_in(&share)?;
    let os = isolated()?;
    let package = dir.path().join("node_modules/@moonshot-ai/kimi-code");
    fs::create_dir_all(package.join("dist"))?;
    let entry = package.join("dist/main.mjs");
    fs::write(&entry, "throw Error('discovery must not execute the CLI')")?;
    let manifest = package.join("package.json");
    fs::write(
        &manifest,
        r#"{"name":"@moonshot-ai/kimi-code","version":"2.11.0","bin":{"kimi":"dist/main.mjs"}}"#,
    )?;
    let id = os.file_identity(&entry)?;
    assert_eq!(os.file_identity(&entry)?, id);
    assert_ne!(os.file_identity(&manifest)?, id);
    assert_ne!(id.file, [0; 16]);
    let rows = scan(&os, Some(&entry));
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["agent_id"], "kimi-code");
    assert_eq!(
        rows[0]["installation_id"],
        scan(&os, Some(&entry))[0]["installation_id"]
    );
    Ok(())
}

mod adapter_installation {
    use super::*;
    use rovewire_desktop_launcher::{
        adapters::{acquire, acquire_selected, remove_selected},
        platform::Metadata,
    };
    use std::sync::atomic::AtomicBool;

    fn remove(
        platform: &impl DesktopPlatform,
        data: &Path,
        agent: &str,
        selected: Option<&Metadata>,
    ) -> Result<Metadata, &'static str> {
        let mut params: Metadata = "{}".parse().unwrap();
        params["agent_id"] = agent.into();
        if let Some(asset) = selected {
            params["asset"] = asset.clone();
        }
        remove_selected(platform, data, &params, cache_file, &AtomicBool::new(false))
    }

    fn catalog() -> Metadata {
        rovewire_desktop_launcher::CATALOG.parse().unwrap()
    }

    fn published_dir() -> PathBuf {
        std::env::var_os("ROVEWIRE_TEST_ADAPTERS")
            .expect("directory containing the pinned Windows ZIPs")
            .into()
    }

    fn archive(dir: &Path, agent: &str, version: &str) -> PathBuf {
        dir.join(format!(
            "{agent}-windows-{}-v{version}.zip",
            rovewire_desktop_launcher::WINDOWS_ARCH
        ))
    }

    #[test]
    fn native_removal_requires_an_unshared_readonly_file() -> io::Result<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let tmp = tempfile::tempdir()?;
        for name in ["plain", "linked", "stream", "writable"] {
            let path = tmp.path().join(name);
            fs::write(&path, b"module")?;
            if name == "linked" {
                fs::hard_link(&path, tmp.path().join("external"))?;
            } else if name == "stream" {
                fs::write(tmp.path().join("stream:extra"), b"keep")?;
            }
            if name != "writable" {
                let mut mode = path.metadata()?.permissions();
                mode.set_readonly(true);
                fs::set_permissions(&path, mode)?;
            }
            let file = fs::File::options()
                .access_mode(FILE_GENERIC_READ | DELETE)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(&path)?;
            if name == "plain" {
                cache_file(&file, CacheAction::Inspect)?;
                cache_file(&file, CacheAction::Remove)?;
            } else {
                assert!(cache_file(&file, CacheAction::Inspect).is_err());
                assert!(cache_file(&file, CacheAction::Remove).is_err());
            }
            drop(file);
            assert_eq!(path.exists(), name != "plain");
        }
        assert_eq!(fs::read(tmp.path().join("stream:extra"))?, b"keep");
        let external = tmp.path().join("external");
        assert!(external.metadata()?.permissions().readonly());
        Ok(())
    }

    #[test]
    #[ignore = "requires Windows Developer Mode or symbolic-link privilege"]
    fn removal_rejects_a_redirected_cache_before_looking_up_the_pin() -> io::Result<()> {
        let os = isolated()?;
        let tmp = tempfile::tempdir()?;
        let profile = tmp.path().join("profile");
        fs::create_dir(&profile)?;
        let keep = profile.join("untouched");
        fs::write(&keep, b"keep")?;
        std::os::windows::fs::symlink_dir(&profile, tmp.path().join("adapters"))?;
        assert_eq!(remove(&os, tmp.path(), "pi", None), Err("invalid_package"));
        assert_eq!(fs::read(keep)?, b"keep");
        Ok(())
    }

    #[test]
    fn removal_distinguishes_a_missing_pin_from_a_corrupt_cache() -> io::Result<()> {
        let os = isolated()?;
        let tmp = tempfile::tempdir()?;
        let data = tmp.path();
        let cache = data.join("adapters");
        let catalog = catalog();
        let pin = &catalog["adapters"]["pi"]["artifacts"][0];
        let dest = cache.join(pin["sha256"].as_str().unwrap());
        let purge = || remove(&os, data, "pi", None);
        assert_eq!(purge().unwrap()["removed"], false);
        assert!(!cache.exists());
        fs::create_dir_all(&dest)?;
        assert_eq!(purge(), Err("invalid_package"));
        let zip = dest.join("package.zip");
        let corrupt = vec![0u8; pin["size_bytes"].as_u64().unwrap() as usize];
        fs::write(&zip, &corrupt)?;
        let mut mode = zip.metadata()?.permissions();
        mode.set_readonly(true);
        fs::set_permissions(&zip, mode)?;
        assert_eq!(purge(), Err("invalid_package"));
        assert_eq!(fs::read(&zip)?, corrupt);
        assert!(zip.metadata()?.permissions().readonly());
        Ok(())
    }

    #[test]
    fn online_install_requires_a_verified_selection() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut http = Harness::worker()?;
        http.data = tmp.path().to_owned();
        let catalog = catalog();
        let ids: Metadata = include_str!("../../../../../scripts/distribution/adapter-ids.json")
            .parse()
            .unwrap();
        let online = |id| acquire(&http, tmp.path(), id, true, None, |_, _| unreachable!());
        for group in ["legacy", "session_host"] {
            for id in ids[group].as_array().unwrap() {
                let id = id.as_str().unwrap();
                let pinned = catalog["adapters"].get(id).is_some();
                if group == "legacy" {
                    assert!(pinned, "missing published pin for {id}");
                }
                let expected = if pinned {
                    "invalid_package"
                } else {
                    "not_installed"
                };
                assert_eq!(online(id), Err(expected), "{id}");
            }
        }
        assert_eq!(online("qoder-cn"), Err("unknown_agent"));
        Ok(())
    }

    #[test]
    #[ignore = "requires the pinned ZIPs in ROVEWIRE_TEST_ADAPTERS"]
    fn published_verified_offline_packages_reject_damage_and_repair() -> io::Result<()> {
        let os = isolated()?;
        let source = published_dir();
        let tmp = tempfile::tempdir()?;
        let catalog = catalog();
        let version = catalog["catalog_version"].as_str().unwrap();
        for agent in catalog["adapters"].as_object().unwrap().keys() {
            let zip = archive(&source, agent, version);
            let run = |file: Option<&Path>| {
                acquire(&os, tmp.path(), agent, file.is_some(), file, |_, _| Ok(()))
            };
            let mut bytes = fs::read(&zip)?;
            bytes[20] ^= 1;
            let corrupt = tmp.path().join("bad.zip");
            fs::write(&corrupt, &bytes)?;
            assert_eq!(run(Some(&corrupt)), Err("invalid_package"), "{agent}");
            assert_eq!(run(None), Err("not_installed"), "{agent}");
            let result = run(Some(&zip)).unwrap();
            assert_eq!(result["adapter_version"], version);
            assert_eq!(result, run(None).unwrap());
            let entry = Path::new(result["adapter"].as_str().unwrap());
            assert!(entry.metadata()?.permissions().readonly());
            let extra = entry.with_file_name("extra.js");
            fs::write(&extra, "unexpected")?;
            assert_eq!(run(None), Err("invalid_package"));
            assert_eq!(remove(&os, tmp.path(), agent, None), Err("invalid_package"));
            assert_eq!(fs::read_to_string(&extra)?, "unexpected");
            assert_eq!(result, run(Some(&zip)).unwrap());
            assert!(!extra.exists());
            assert_eq!(result, run(None).unwrap());
            let purge = || remove(&os, tmp.path(), agent, None).unwrap();
            assert_eq!(purge()["removed"], true);
            assert_eq!(purge()["removed"], false);
            assert!(!entry.parent().unwrap().exists());
            assert!(zip.is_file());
        }
        Ok(())
    }

    // Use the service's Ed25519 verifier and receipt reader. Rust receives the
    // same selections as adapter.install and adapter.verify, never raw index data.
    const SELECT_RELEASE: &str = r#"
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { AdapterUpdates } from '../shared/service/adapter-updates.mjs';
import { AGENT_IDS, SESSION_HOST_IDS, catalogAgentIds } from '../../../scripts/distribution/adapter-catalog.mjs';

const [kind, dir] = process.argv.slice(1);
const arm = process.arch === 'arm64';
const catalog = JSON.parse(readFileSync('../shared/launcher/rules/' + (arm ? 'arm64/' : '') + 'catalog.json'));
const node = JSON.parse(readFileSync('../../../scripts/distribution/node-windows-'+process.arch+'.json'));
const pinned = catalogAgentIds(catalog, catalog.catalog_version, undefined, process.arch);
const expected = kind === 'published' ? pinned : AGENT_IDS;
const known = new Set(AGENT_IDS);
const production = readFileSync('../shared/update-public-keys/adapter-index-public.pem');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const testKey = publicKey.export({ type: 'spki', format: 'pem' });
function signed(adapters) {
  const payload = JSON.stringify({ format: 'rovewire-windows-'+process.arch+'-r3-v1', adapters });
  return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') };
}
function describe(bytes, version) {
  return { version, notes: 'Installation fixture', size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
}
function nextVersion(baseline) {
  const parts = baseline.split('.').map(Number);
  const index = parts.findLastIndex(part => part < 999999);
  assert.ok(index >= 0);
  parts[index]++;
  return parts.join('.');
}

// A complete ZIP32 STORE archive, including CRCs and a central directory.
// Fixture modules are inert. No downloaded package is ever executed.
function storedZip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const path = Buffer.from(name), data = Buffer.from(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x2821, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(path.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    local.push(header, path, data);
    central.push(record, path);
    offset += header.length + path.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function fixtureZip(id, version) {
  const manifest = { schema_version: 1, agent_id: id, adapter_id: id, version, platform: 'windows',
    arch: process.arch, entry: 'launch.mjs', protocol_revision: 3, launch_contract: 1,
    runtime: 'node', min_node_version: node.version };
  const files = new Map([
    ['adapter.json', JSON.stringify(manifest)],
    ['package.json', JSON.stringify({ version, type: 'module', main: './launch.mjs' })],
    ['launch.mjs', 'export {};'],
  ]);
  const common = { name: '@rovewire-labs/common', type: 'module', version, exports: {} };
  const prefix = 'node_modules/@rovewire-labs/common/';
  for (const name of ['index', 'contract-data', 'workspace', 'launch-contract', 'journal', 'server']) {
    const path = 'dist/' + name + '.js';
    common.exports[name === 'index' ? '.' : './' + name] = './' + path;
    files.set(prefix + path, 'export {};');
  }
  files.set(prefix + 'package.json', JSON.stringify(common));
  if (SESSION_HOST_IDS.includes(id)) {
    for (const name of ['acp-config', 'acp-events', 'acp-interactions', 'acp', 'changes', 'controls',
      'host', 'index', 'installation', 'interactions', 'inventory', 'pool', 'rpc', 'turn',
      'zcode-projection', 'zcode-rpc', 'zcode']) {
      files.set('session-host/' + name + '.mjs', 'export {};');
    }
  } else {
    const modules = {
      codex: ['cli', 'index', 'discovery', 'compatibility', 'host', 'server'],
      pi: ['cli', 'pi/discovery', 'pi/approval', 'host', 'server'],
      dsh: ['index', 'dsh-host'],
    };
    const cli = ['cli', 'installation', 'host', 'server', 'driver', 'native-history', 'journal'];
    for (const name of modules[id] ?? cli) files.set('dist/' + name + '.js', 'export {};');
    if (!modules[id]) files.set('index.mjs', 'export {};');
    if (id === 'dsh') files.set('dsh-bootstrap.mjs', 'export {};');
  }
  return storedZip(files);
}

let key = production, envelope;
if (kind === 'generated') {
  const version = nextVersion(catalog.catalog_version);
  const adapters = {};
  for (const id of expected) {
    const bytes = fixtureZip(id, version);
    writeFileSync(join(dir, id + '-windows-'+process.arch+'-v' + version + '.zip'), bytes, { flag: 'wx' });
    adapters[id] = describe(bytes, version);
  }
  key = testKey;
  envelope = signed(adapters);
} else {
  // A controlled external release may have an independently supplied test
  // key. Never take a key from an index, the ZIP directory, or a failed retry.
  if (kind === 'external' && process.env.ROVEWIRE_TEST_UPDATE_PUBLIC_KEY) {
    key = readFileSync(process.env.ROVEWIRE_TEST_UPDATE_PUBLIC_KEY);
  }
  const raw = readFileSync(join(dir, arm ? 'index-arm64.json' : 'index.json'));
  assert.ok(raw.length <= 65536);
  envelope = JSON.parse(raw);
}

const records = new Map();
const manager = { connections: {}, changed() {}, read: name => records.get(name),
  save: (name, record) => records.set(name, structuredClone(record)) };
const updates = new AdapterUpdates(manager, known, [key], async () => JSON.stringify(envelope));
const selected = {}, restored = {};
for (const id of expected) {
  const choice = await updates.firstInstall(id);
  assert.deepEqual(updates.offlineInstall(id, envelope), choice);
  selected[id] = choice.asset;
  updates.select(id, choice);
  manager.connections[id] = { adapter_version: choice.asset.version };
}
assert.equal(updates.catalog.size, expected.length);
const restart = new AdapterUpdates(manager, known, [key]);
for (const id of expected) {
  restored[id] = restart.selectedAsset(id);
  assert.deepEqual(restored[id], selected[id]);
}

const target = expected.includes('cursor') ? 'cursor' : 'codex';
const signature = Buffer.from(envelope.signature, 'base64');
signature[0] ^= 1;
const forged = { ...envelope, signature: signature.toString('base64') };
const bad = new AdapterUpdates(manager, known, [key], async () => JSON.stringify(forged));
await assert.rejects(bad.firstInstall(target), /invalid_index/);
assert.throws(() => bad.offlineInstall(target, forged), /invalid_index/);
records.get('update-' + target).current = forged;
const damaged = new AdapterUpdates(manager, known, [key]);
assert.equal(damaged.installed.has(target), false);
if (kind === 'generated') {
  assert.throws(() => damaged.selectedAsset(target), { code: 'invalid_package' });
}

// Sign each mismatch before selection. Only the dsh case has the wrong
// digest. The other three exercise the archive and manifest checks.
const invalid = signed({
  codex: describe(Buffer.from('PK\x03\x04'), selected.codex.version),
  'claude-code': selected.antigravity,
  pi: { ...selected.pi, version: nextVersion(selected.pi.version) },
  dsh: { ...selected.dsh, sha256: '0'.repeat(64) },
});
const fixture = new AdapterUpdates({ connections: {} }, known, [testKey]);
const rejected = {};
for (const id of ['codex', 'claude-code', 'pi', 'dsh']) {
  rejected[id] = fixture.offlineInstall(id, invalid).asset;
}
const pinnedOnly = new AdapterUpdates({ connections: {} }, known, [production]);
assert.throws(() => pinnedOnly.offlineInstall('codex', invalid), /invalid_index/);
process.stdout.write(JSON.stringify({ selected, restored, rejected }));
"#;

    fn selections(kind: &str, source: &Path) -> io::Result<Metadata> {
        let node = std::env::var_os("ROVEWIRE_TEST_NODE").expect("absolute path to node.exe");
        let output = std::process::Command::new(node)
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args(["--input-type=module", "--eval", SELECT_RELEASE, "--", kind])
            .arg(source)
            .output()?;
        assert!(
            output.status.success(),
            "{kind} selection verification failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout).unwrap().parse().unwrap())
    }

    #[test]
    #[ignore = "requires ROVEWIRE_TEST_NODE and ROVEWIRE_TEST_ADAPTERS with ZIPs and index.json"]
    fn signed_published_packages_match_builtin_pins() -> io::Result<()> {
        exercise_release("published", published_dir(), None)
    }

    #[test]
    #[ignore = "requires ROVEWIRE_TEST_NODE, optional signed 15-agent ROVEWIRE_TEST_UPDATES"]
    fn updates_isolate_versions_and_bind_manifest() -> io::Result<()> {
        let generated = tempfile::tempdir()?;
        let supplied = std::env::var_os("ROVEWIRE_TEST_UPDATES").filter(|s| !s.is_empty());
        let (kind, source) = match supplied {
            Some(path) => ("external", PathBuf::from(path)),
            None => ("generated", generated.path().to_owned()),
        };
        let prior = std::env::var_os("ROVEWIRE_TEST_ADAPTERS")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        exercise_release(kind, source, prior.as_deref())
    }

    fn exercise_release(kind: &str, source: PathBuf, prior: Option<&Path>) -> io::Result<()> {
        let mut http = Harness::worker()?;
        http.data = source;
        let release = selections(kind, &http.data)?;
        let selected = release["selected"].as_object().unwrap();
        let catalog = catalog();
        let pins = catalog["adapters"].as_object().unwrap();
        let baseline = catalog["catalog_version"].as_str().unwrap();
        if kind == "published" {
            assert_eq!(selected.len(), pins.len());
        } else {
            assert_eq!(selected.len(), 15);
        }
        let tmp = tempfile::tempdir()?;
        let data = tmp.path();
        let import = |root: &Path, id: &str, asset: &Metadata, zip: &Path| {
            acquire_selected(&http, root, id, true, Some(zip), Some(asset), |_, _| {
                unreachable!("offline imports must not download")
            })
        };
        let rejected = &release["rejected"];
        let broken = data.join("truncated.zip");
        fs::write(&broken, b"PK\x03\x04")?;
        let original =
            |id: &str| archive(&http.data, id, selected[id]["version"].as_str().unwrap());
        for (id, path) in [
            ("codex", broken),
            ("claude-code", original("antigravity")),
            ("pi", original("pi")),
        ] {
            let bytes = fs::read(&path)?;
            let asset = &rejected[id];
            assert_eq!(asset["size_bytes"], bytes.len());
            assert_eq!(asset["sha256"], http.sha256(&bytes)?);
            assert_eq!(
                import(data, id, asset, &path),
                Err("invalid_package"),
                "{id}"
            );
        }
        let bad_digest = &rejected["dsh"];
        assert_ne!(bad_digest["sha256"], selected["dsh"]["sha256"]);
        let mut received = 0;
        let result = acquire_selected(&http, data, "dsh", true, None, Some(bad_digest), |n, _| {
            received = n;
            Ok(())
        });
        assert_eq!(bad_digest["size_bytes"], received);
        assert_eq!(result, Err("invalid_package"));
        assert_eq!(fs::read_dir(data.join("adapters"))?.count(), 0);

        let offline = tempfile::tempdir()?;
        for (agent, asset) in selected {
            let version = asset["version"].as_str().unwrap();
            let zip = original(agent);
            let builtin = |file: Option<&Path>| {
                acquire(&http, data, agent, file.is_some(), file, |_, _| Ok(()))
            };
            let pin = &catalog["adapters"][agent]["artifacts"][0];
            if kind == "published" {
                assert_eq!(version, baseline);
                assert_eq!(asset["sha256"], pin["sha256"], "{agent}");
                assert_eq!(asset["size_bytes"], pin["size_bytes"], "{agent}");
            } else if !pins.contains_key(agent) {
                assert_eq!(builtin(Some(&zip)), Err("not_installed"), "{agent}");
            } else if pin["sha256"] != asset["sha256"] {
                assert_eq!(builtin(Some(&zip)), Err("invalid_package"), "{agent}");
            }
            let old = prior
                .filter(|_| pins.contains_key(agent))
                .map(|dir| builtin(Some(&archive(dir, agent, baseline))).unwrap());

            let verify = |root: &Path| {
                let receipt = &release["restored"][agent];
                acquire_selected(&http, root, agent, false, None, Some(receipt), |_, _| {
                    unreachable!("receipt recovery must not download")
                })
            };
            // Prove a first offline import can succeed without an online cache.
            let imported = import(offline.path(), agent, asset, &zip).unwrap();
            assert_eq!(imported["adapter_version"], version);
            assert_eq!(verify(offline.path()).unwrap(), imported);

            let size = asset["size_bytes"].as_u64().unwrap() as usize;
            if agent == "dsh" && old.is_none() {
                let cancelled =
                    acquire_selected(&http, data, agent, true, None, Some(asset), |_, _| {
                        Err(io::ErrorKind::Interrupted.into())
                    });
                assert_eq!(cancelled, Err("cancelled"));
                assert_eq!(verify(data), Err("not_installed"));
            }
            let mut received = 0;
            let online =
                acquire_selected(&http, data, agent, true, None, Some(asset), |n, total| {
                    assert_eq!(total, size);
                    assert!(n > received && n <= total);
                    received = n;
                    Ok(())
                })
                .unwrap_or_else(|code| panic!("{agent} online install: {code}"));
            assert_eq!(received, size);
            assert_eq!(online["adapter_version"], version);
            let entry = Path::new(online["adapter"].as_str().unwrap());
            let dest = data
                .join("adapters")
                .join(asset["sha256"].as_str().unwrap());
            assert_eq!(entry, dest.join("launch.mjs"));
            assert!(entry.is_file());
            assert_eq!(verify(data).unwrap(), online);
            if let Some(ref old) = old {
                if pin["sha256"] != asset["sha256"] {
                    assert_ne!(old["adapter"], online["adapter"]);
                }
                assert_eq!(&builtin(None).unwrap(), old);
            } else if kind == "published" {
                assert_eq!(builtin(None).unwrap(), online);
            } else if !pins.contains_key(agent) {
                assert_eq!(builtin(None), Err("not_installed"), "{agent}");
            }
            let receipt = &release["restored"][agent];
            let other = if agent == "pi" { "codex" } else { "pi" };
            let purge = |id: &str| remove(&http, data, id, Some(receipt));
            assert_eq!(purge(other), Err("invalid_package"));
            let empty = dest.join("empty");
            fs::create_dir(&empty)?;
            assert_eq!(purge(agent), Err("invalid_package"));
            fs::remove_dir(&empty)?;
            assert_eq!(verify(data).unwrap(), online);
            assert_eq!(purge(agent).unwrap()["removed"], true);
            assert!(!dest.exists());
            assert_eq!(purge(agent).unwrap()["removed"], false);
            assert_eq!(verify(offline.path()).unwrap(), imported);
            if let Some(old) = old
                && pin["sha256"] != asset["sha256"]
            {
                assert_eq!(builtin(None).unwrap(), old);
            }
            if agent == "dsh" {
                let imported = Path::new(imported["adapter"].as_str().unwrap());
                let external = offline.path().join("outside.mjs");
                fs::hard_link(imported, &external)?;
                assert_eq!(
                    remove(&http, offline.path(), agent, Some(receipt)),
                    Err("invalid_package")
                );
                assert!(external.metadata()?.permissions().readonly());
                assert_eq!(fs::read(&external)?, fs::read(imported)?);
            }
        }
        Ok(())
    }
}
