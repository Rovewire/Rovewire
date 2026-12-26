use super::*;
use std::{
    cell::{Cell, RefCell},
    fs,
};

const ADAPTER_VERSION: &str = "0.0.1.26.1224.1";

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
    fn open_browser(&self, url: &str) -> io::Result<()> {
        assert_eq!(url, "http://127.0.0.1:4567/");
        self.opens.set(self.opens.get() + 1);
        if self.opens.get() == 1 {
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
        } else {
            fs::write(self.data.join("woken"), [])?;
        }
        Ok(())
    }
}

#[test]
#[ignore = "requires ROVEWIRE_TEST_NODE pointing to a local node.exe"]
fn real_node_auth_wake_and_job_cleanup() -> io::Result<()> {
    let source = std::env::var_os("ROVEWIRE_TEST_NODE").expect("node.exe path");
    let root = tempfile::tempdir()?;
    let program = root.path().join("apps with spaces");
    for dir in ["runtime", "resources", "web", "service"] {
        fs::create_dir_all(program.join(dir))?;
    }
    fs::copy(source, program.join("runtime/node.exe"))?;
    fs::write(
        program.join("service/main.mjs"),
        include_str!("fixture.mjs"),
    )?;
    let exe = program.join("Rovewire.exe");
    fs::write(&exe, [])?;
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
        let result = lifecycle::run(&harness, &layout);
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

#[test]
#[ignore = "requires the five pinned ZIPs in ROVEWIRE_TEST_ADAPTERS"]
fn verified_offline_packages_reject_damage_and_repair() -> io::Result<()> {
    use rovewire_desktop_launcher::adapters::acquire;
    let os = isolated()?;
    let source = PathBuf::from(std::env::var_os("ROVEWIRE_TEST_ADAPTERS").unwrap());
    let tmp = tempfile::tempdir()?;
    for agent in ["pi", "codex", "claude-code", "antigravity", "dsh"] {
        let zip = source.join(format!("{agent}-windows-x64-v{ADAPTER_VERSION}.zip"));
        let run = |file: Option<&Path>| {
            acquire(&os, tmp.path(), agent, file.is_some(), file, |_, _| Ok(()))
        };
        let mut bytes = fs::read(&zip)?;
        bytes[20] ^= 1;
        let corrupt = tmp.path().join("bad.zip");
        fs::write(&corrupt, &bytes)?;
        assert_eq!(run(Some(&corrupt)).unwrap_err(), "invalid_package");
        let http = Harness {
            os: isolated()?,
            data: source.clone(),
            opens: Cell::new(0),
            descendant: RefCell::new(None),
        };
        if agent == "dsh" {
            let failure = acquire(&http, tmp.path(), agent, true, None, |_, _| {
                Err(io::ErrorKind::Interrupted.into())
            });
            assert_eq!(failure.unwrap_err(), "cancelled");
            assert_eq!(run(None).unwrap_err(), "not_installed");
        }
        let mut received = 0;
        let online = acquire(&http, tmp.path(), agent, true, None, |n, total| {
            assert!(n > received && n <= total);
            received = n;
            Ok(())
        })
        .unwrap();
        assert_eq!(received, bytes.len());
        let result = run(Some(&zip)).unwrap();
        assert_eq!(online, result);
        assert_eq!(result, run(None).unwrap());
        let entry = Path::new(result["adapter"].as_str().unwrap());
        assert!(entry.is_file());
        fs::write(entry.with_file_name("extra.js"), "unexpected")?;
        assert_eq!(run(None).unwrap_err(), "invalid_package");
        assert_eq!(result, run(Some(&zip)).unwrap());
    }
    Ok(())
}

#[test]
fn discovery_is_read_only_and_skips_unowned_shims() -> io::Result<()> {
    use rovewire_desktop_launcher::discovery::scan;
    let os = isolated()?;
    let tmp = tempfile::tempdir()?;
    let shim = tmp.path().join("dsh.cmd");
    fs::write(&shim, "exit 1")?;
    assert!(scan(&os, Some(&shim)).is_empty());
    let pkg = tmp.path().join("node_modules/@deepseek-ai/dsh");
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
#[ignore = "requires a signed release fixture in ROVEWIRE_TEST_UPDATES and pinned ZIPs"]
fn updates_isolate_versions_and_bind_manifest() -> io::Result<()> {
    use rovewire_desktop_launcher::adapters::{acquire, acquire_selected};
    let mut http = Harness::worker()?;
    http.data = PathBuf::from(std::env::var_os("ROVEWIRE_TEST_UPDATES").unwrap());
    let source = PathBuf::from(std::env::var_os("ROVEWIRE_TEST_ADAPTERS").unwrap());
    use rovewire_desktop_launcher::platform::Metadata;
    let envelope: Metadata = fs::read_to_string(http.data.join("index.json"))?
        .parse()
        .unwrap();
    let payload: Metadata = envelope["payload"].as_str().unwrap().parse().unwrap();
    let tmp = tempfile::tempdir()?;
    for agent in ["pi", "codex", "claude-code", "antigravity", "dsh"] {
        let zip = source.join(format!("{agent}-windows-x64-v{ADAPTER_VERSION}.zip"));
        let old = acquire(&http, tmp.path(), agent, true, Some(&zip), |_, _| Ok(())).unwrap();
        let asset = &payload["adapters"][agent];
        let install = |value: &Metadata, file: Option<&Path>| {
            acquire_selected(&http, tmp.path(), agent, true, file, Some(value), |_, _| {
                Ok(())
            })
        };
        let mut wrong = asset.clone();
        wrong["sha256"] = "0".repeat(64).into();
        assert_eq!(install(&wrong, None).unwrap_err(), "invalid_package");
        let path = http.data.join(format!(
            "{agent}-windows-x64-v{}.zip",
            asset["version"].as_str().unwrap()
        ));
        wrong = asset.clone();
        wrong["version"] = "9.9.9.9.9.9".into();
        assert_eq!(install(&wrong, Some(&path)).unwrap_err(), "invalid_package");
        let new = install(asset, None).unwrap();
        assert_ne!(old["adapter"], new["adapter"]);
        assert_eq!(
            new,
            acquire_selected(
                &http,
                tmp.path(),
                agent,
                false,
                None,
                Some(asset),
                |_, _| Ok(())
            )
            .unwrap()
        );
        assert_eq!(
            old,
            acquire(&http, tmp.path(), agent, false, None, |_, _| Ok(())).unwrap()
        );
    }
    Ok(())
}
