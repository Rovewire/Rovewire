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
    let Instance::Primary(guard) = os.acquire_instance()? else {
        panic!()
    };
    assert!(matches!(os.acquire_instance()?, Instance::Notified));
    drop(guard);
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
