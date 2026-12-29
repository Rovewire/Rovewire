use crate::{ipc::*, layout::*, lifecycle::run, platform::*};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    rc::Rc,
};
use tempfile::TempDir;

mod bundled;

fn hello(session: &Session) -> Frame {
    Frame::Hello {
        protocol: PROTOCOL.into(),
        token: session.credential().to_owned(),
    }
}
fn request(id: &str, method: &str, params: Value) -> Frame {
    Frame::Request {
        id: id.into(),
        method: method.into(),
        params,
    }
}

#[test]
fn all_frames_roundtrip_fragmented_and_concatenated() {
    let mut session = Session::new().unwrap();
    let hello = hello(&session);
    let ack = session.accept(&hello).unwrap().unwrap();
    let frames = [
        hello,
        ack,
        request("1", "service.ready", json!({"instance":"测试"})),
        Frame::Stop { id: "end".into() },
        Frame::Cancel { id: "1".into() },
        Frame::Progress {
            id: "1".into(),
            progress: json!(50),
        },
        Frame::Result {
            id: "1".into(),
            result: Value::Null,
        },
        Frame::Error {
            id: "2".into(),
            code: "failed".into(),
        },
    ];
    let mut bytes = Vec::new();
    for frame in &frames {
        write_frame(&mut bytes, frame).unwrap();
    }
    assert_eq!(
        &bytes[..4],
        &(serde_json::to_vec(&frames[0]).unwrap().len() as u32).to_be_bytes()
    );
    struct Bytes<'a>(&'a [u8]);
    impl Read for Bytes<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            self.0.read(&mut buf[..1])
        }
    }
    let mut reader = Bytes(&bytes);
    for frame in frames {
        assert!(read_frame(&mut reader).unwrap() == frame);
    }
    assert!(reader.0.is_empty());
}

#[test]
fn malformed_truncated_and_oversize_frames_are_rejected() {
    for bytes in [
        &[0, 0, 0][..],
        &[0, 0, 0, 0],
        &[0, 0, 0, 1, 255],
        &[0, 0, 0, 2, 123],
        &[0, 0, 0, 2, 123, 125],
        &[0, 16, 0, 1],
    ] {
        assert!(read_frame(bytes).is_err());
    }
    let frame = |n| Frame::Cancel { id: "a".repeat(n) };
    let max = MAX_FRAME - serde_json::to_vec(&frame(0)).unwrap().len();
    let mut buf = Vec::new();
    write_frame(&mut buf, &frame(max)).unwrap();
    assert_eq!(buf.len(), MAX_FRAME + 4);
    assert!(read_frame(&buf[..]).unwrap() == frame(max));
    assert!(write_frame(&mut buf, &frame(max + 1)).is_err());
    assert_eq!(buf.len(), MAX_FRAME + 4);
}

#[test]
fn handshake_is_one_shot_and_bound_to_version_and_session() {
    let mut a = Session::new().unwrap();
    let mut b = Session::new().unwrap();
    let good = hello(&a);
    assert!(a.accept(&hello(&b)).is_err());
    assert!(a.accept(&good).is_err());
    let h = hello(&b);
    assert!(b.accept(&h).is_ok());
    assert!(b.accept(&h).is_err());
    let mut c = Session::new().unwrap();
    assert!(
        c.accept(&Frame::Hello {
            protocol: "desktop_ipc_future".into(),
            token: c.credential().into()
        })
        .is_err()
    );
    let mut d = Session::new().unwrap();
    assert!(
        d.accept(&request("1", "discovery.scan", json!({})))
            .is_err()
    );
}

#[test]
fn terminal_is_unique_even_after_cancel() {
    let mut s = Session::new().unwrap();
    s.accept(&hello(&s)).unwrap();
    let req = request("1", "discovery.scan", Value::Null);
    let cancel = Frame::Cancel { id: "1".into() };
    let progress = Frame::Progress {
        id: "1".into(),
        progress: json!(1),
    };
    let result = Frame::Result {
        id: "1".into(),
        result: Value::Null,
    };
    assert!(s.reply(&result).is_err());
    s.accept(&req).unwrap();
    assert!(s.accept(&req).is_err());
    s.reply(&progress).unwrap();
    s.accept(&cancel).unwrap();
    assert!(s.accept(&cancel).is_err());
    assert!(s.reply(&progress).is_err());
    s.reply(&Frame::Error {
        id: "1".into(),
        code: "cancelled".into(),
    })
    .unwrap();
    assert!(s.reply(&result).is_err());
    assert!(s.accept(&req).is_err());
    assert!(s.accept(&result).is_err());
}

#[derive(Default)]
struct Trace {
    calls: RefCell<Vec<String>>,
    replies: RefCell<Vec<Frame>>,
}
struct Mock {
    _root: TempDir,
    data: PathBuf,
    exe: PathBuf,
    trace: Rc<Trace>,
    primary: bool,
    events: RefCell<VecDeque<Option<Frame>>>,
    fail_open: Cell<bool>,
    digests: RefCell<Vec<(Vec<u8>, String)>>,
}
impl Mock {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let program = root.path().join("program");
        fs::create_dir(&program).unwrap();
        let exe = program.join("Rovewire");
        fs::write(&exe, []).unwrap();
        let mock = Self {
            data: root.path().join("data"),
            _root: root,
            exe,
            trace: Rc::default(),
            primary: true,
            events: RefCell::default(),
            fail_open: Cell::default(),
            digests: RefCell::default(),
        };
        let layout = mock.layout();
        for path in [
            layout.program().join("app"),
            layout.resources(),
            program.join("service"),
            program.join("runtime"),
        ] {
            fs::create_dir(path).unwrap();
        }
        for path in [
            layout.node(),
            layout.service(),
            layout.gateway(),
            layout.window(),
        ] {
            fs::write(path, []).unwrap();
        }
        mock
    }
    fn layout(&self) -> Layout {
        Layout::resolve(self, &self.exe).unwrap()
    }
    fn queue(&self, events: impl IntoIterator<Item = Option<Frame>>) {
        self.events.borrow_mut().extend(events);
    }
}
struct Service {
    events: VecDeque<Option<Frame>>,
    trace: Rc<Trace>,
}
impl Drop for Service {
    fn drop(&mut self) {
        self.trace.calls.borrow_mut().push("drop".into());
    }
}
impl OwnedService for Service {
    fn receive(&mut self, _: bool, wake: &mut dyn FnMut()) -> io::Result<Frame> {
        loop {
            match self.events.pop_front().ok_or(io::ErrorKind::BrokenPipe)? {
                Some(frame) => return Ok(frame),
                None => wake(),
            }
        }
    }
    fn send(&mut self, frame: &Frame) -> io::Result<()> {
        let mut bytes = vec![];
        write_frame(&mut bytes, frame)?;
        self.trace
            .replies
            .borrow_mut()
            .push(read_frame(&bytes[..])?);
        Ok(())
    }
    fn finish(self) -> io::Result<()> {
        self.trace.calls.borrow_mut().push("finish".into());
        Ok(())
    }
}
impl DesktopPlatform for Mock {
    fn worker() -> io::Result<Self> {
        Ok(Self::new())
    }
    type Guard = ();
    type Service = Service;
    fn sha256(&self, bytes: &[u8]) -> io::Result<String> {
        self.trace.calls.borrow_mut().push("hash".into());
        Ok(self
            .digests
            .borrow()
            .iter()
            .find(|(data, _)| data == bytes)
            .map(|(_, digest)| digest.clone())
            .unwrap_or_else(|| "0".repeat(64)))
    }
    fn user_data_dir(&self) -> io::Result<PathBuf> {
        Ok(self.data.clone())
    }
    fn acquire_instance(&self) -> io::Result<Instance<()>> {
        Ok(if self.primary {
            Instance::Primary(())
        } else {
            Instance::Notified
        })
    }
    fn file_identity(&self, path: &Path) -> io::Result<FileIdentity> {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        path.canonicalize()?.hash(&mut hash);
        Ok(FileIdentity {
            volume: 0,
            file: (hash.finish() as u128).to_le_bytes(),
        })
    }
    fn open_window(
        &self,
        layout: &Layout,
        _: &mut Self::Service,
        launch: &WindowLaunch,
    ) -> io::Result<WindowWake<'_>> {
        assert!(layout.window().is_file());
        assert_eq!(launch.endpoint.len(), 64);
        assert_eq!(launch.ticket.len(), 64);
        assert_ne!(launch.endpoint, launch.ticket);
        self.trace.calls.borrow_mut().push("window".into());
        if self.fail_open.replace(false) {
            return Err(io::ErrorKind::Other.into());
        }
        Ok(Box::new(|| {
            self.trace.calls.borrow_mut().push("wake".into())
        }))
    }
    fn spawn_owned(
        &self,
        _: (),
        layout: &Layout,
        id: &str,
        token: &str,
    ) -> io::Result<Self::Service> {
        assert_eq!(layout.data(), self.data);
        assert!(layout.data().is_dir());
        assert!(id != token && token.len() == 64 && id.len() == 64);
        self.trace.calls.borrow_mut().push("spawn".into());
        let mut events = self.events.take();
        events.push_front(Some(Frame::Hello {
            protocol: PROTOCOL.into(),
            token: token.into(),
        }));
        Ok(Service {
            events,
            trace: self.trace.clone(),
        })
    }
}

const INSTANCE: &str = "88888888-5c53-484a-ad26-4a38d958c611";
fn ready() -> Option<Frame> {
    Some(request(
        "1",
        "service.ready",
        json!({"instance":INSTANCE,"revision":3}),
    ))
}
fn shutdown() -> Option<Frame> {
    Some(request("end", "service.shutdown", Value::Null))
}

#[test]
fn startup_wakes_only_the_owned_window_and_closes_in_order() {
    let m = Mock::new();
    m.queue([None, ready(), None, None, shutdown()]);
    run(&m, &m.layout()).unwrap();
    assert_eq!(
        *m.trace.calls.borrow(),
        ["spawn", "window", "wake", "wake", "finish", "drop"]
    );
    let replies = m.trace.replies.borrow();
    let [
        Frame::HelloAck { capabilities, .. },
        Frame::Result { result, .. },
        Frame::Result { id, .. },
    ] = replies.as_slice()
    else {
        panic!("unexpected launch sequence");
    };
    assert_eq!(capabilities, &CAPABILITIES);
    assert_eq!(id, "end");
    assert_eq!(result["instance"], INSTANCE);
    assert_eq!(result["revision"], 3);
    assert_ne!(result["ticket"], result["endpoint"]);
}

#[test]
fn readiness_is_typed_and_cannot_choose_a_window_or_request_stop() {
    let m = Mock::new();
    m.queue([
        Some(request("a", "window.exit", Value::Null)),
        Some(request("b", "service.ready", json!({"revision":3}))),
        Some(request(
            "c",
            "service.ready",
            json!({"instance":INSTANCE,"revision":4}),
        )),
        Some(request(
            "d",
            "service.ready",
            json!({"instance":INSTANCE,"revision":3,"path":"untrusted"}),
        )),
        Some(request(
            "e",
            "service.ready",
            json!({"instance":"invalid","revision":3}),
        )),
        ready(),
        Some(request(
            "f",
            "service.ready",
            json!({"instance":INSTANCE,"revision":3}),
        )),
        Some(request("g", "service.shutdown", json!({"id":"unowned"}))),
        shutdown(),
    ]);
    run(&m, &m.layout()).unwrap();
    assert_eq!(
        *m.trace.calls.borrow(),
        ["spawn", "window", "finish", "drop"]
    );
    let replies = m.trace.replies.borrow();
    let codes: Vec<_> = replies
        .iter()
        .filter_map(|f| match f {
            Frame::Error { code, .. } => Some(code.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        codes,
        [
            "unsupported_capability",
            "invalid_request",
            "invalid_request",
            "invalid_request",
            "invalid_request",
            "already_ready",
            "invalid_request"
        ]
    );
}
#[test]
fn a_window_failure_does_not_start_another_client_or_leave_a_service() {
    let m = Mock::new();
    m.fail_open.set(true);
    m.queue([ready()]);
    assert_eq!(
        run(&m, &m.layout()).unwrap_err().kind(),
        io::ErrorKind::BrokenPipe
    );
    assert_eq!(*m.trace.calls.borrow(), ["spawn", "window", "drop"]);
    assert!(matches!(&m.trace.replies.borrow()[1],Frame::Error{code,..} if code=="window_failed"));
}
#[test]
fn duplicate_request_closes_transport_without_repeating_effect() {
    let m = Mock::new();
    m.queue([ready(), ready()]);
    assert!(run(&m, &m.layout()).is_err());
    assert_eq!(*m.trace.calls.borrow(), ["spawn", "window", "drop"]);
    assert_eq!(m.trace.replies.borrow().len(), 2);
}
#[test]
fn secondary_only_notifies() {
    let mut m = Mock::new();
    m.primary = false;
    run(&m, &m.layout()).unwrap();
    assert!(m.trace.calls.borrow().is_empty());
    assert!(!m.data.exists());
}

#[test]
fn missing_required_assets_prevent_spawn() {
    for asset in [
        Layout::node,
        Layout::service,
        Layout::window,
        Layout::resources,
    ] {
        let m = Mock::new();
        let path = asset(&m.layout());
        if path.is_dir() {
            fs::remove_dir(path).unwrap();
        } else {
            fs::remove_file(path).unwrap();
        }
        assert_eq!(
            run(&m, &m.layout()).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        assert!(m.trace.calls.borrow().is_empty());
        assert!(!m.data.exists());
    }
}

#[test]
fn missing_gateway_still_opens_the_workbench() {
    let m = Mock::new();
    fs::remove_file(m.layout().gateway()).unwrap();
    m.queue([ready(), shutdown()]);
    run(&m, &m.layout()).unwrap();
    assert_eq!(
        *m.trace.calls.borrow(),
        ["spawn", "window", "finish", "drop"]
    );
}

#[test]
fn program_is_read_only_and_config_is_versioned_and_replaced() {
    let mut m = Mock::new();
    let l = m.layout();
    for i in 1..=2 {
        l.write_config(&m, "state", json!({"schema_version":99,"n":i}))
            .unwrap();
    }
    let dir = m.data.join("launcher");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(dir.join("config-state.json")).unwrap()).unwrap(),
        json!({"schema_version":1,"n":2})
    );
    assert!(l.write_config(&m, "../bad", json!({})).is_err());
    m.data = l.program().join("missing/nested");
    assert!(Layout::resolve(&m, &m.exe).is_err());
    assert!(!l.program().join("missing").exists());
}
#[cfg(unix)]
#[test]
fn symlink_to_program_cannot_redirect_writes() {
    let m = Mock::new();
    let l = m.layout();
    std::os::unix::fs::symlink(l.resources(), &m.data).unwrap();
    assert!(Layout::resolve(&m, &m.exe).is_err());
    assert!(l.write_config(&m, "x", json!({})).is_err());
    assert!(run(&m, &l).is_err());
    assert_eq!(fs::read_dir(l.resources()).unwrap().count(), 0);
}
#[test]
fn platform_paths_follow_data_conventions() {
    let m = Mock::new();
    let home = m.data.as_path();
    assert_eq!(
        macos_user_data_dir(home),
        home.join("Library/Application Support/Rovewire")
    );
    assert_eq!(linux_user_data_dir(Some(home), home), home.join("rovewire"));
    assert_eq!(
        linux_user_data_dir(Some(Path::new("relative")), home),
        home.join(".local/share/rovewire")
    );
}

#[test]
fn launcher_config_cannot_follow_a_redirected_subdirectory() {
    let m = Mock::new();
    let layout = m.layout();
    fs::create_dir_all(m.data.join("launcher/config-busy.json")).unwrap();
    assert!(layout.write_config(&m, "busy", json!({"value":1})).is_err());
    let entries = fs::read_dir(m.data.join("launcher")).unwrap();
    assert_eq!(
        entries.count(),
        1,
        "a failed persist must remove its temp file"
    );
    #[cfg(unix)]
    {
        fs::rename(m.data.join("launcher"), m.data.join("old")).unwrap();
        std::os::unix::fs::symlink(layout.program(), m.data.join("launcher")).unwrap();
        assert!(layout.write_config(&m, "state", json!({})).is_err());
        assert!(!layout.program().join("config-state.json").exists());
    }
}

#[test]
fn immediate_shutdown_does_not_require_a_window_or_gateway() {
    let m = Mock::new();
    m.queue([shutdown()]);
    run(&m, &m.layout()).unwrap();
    assert_eq!(*m.trace.calls.borrow(), ["spawn", "finish", "drop"]);
}
