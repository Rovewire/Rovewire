use super::*;
use rovewire_desktop_launcher::{
    ipc::{self, Frame},
    platform::OwnedService,
};
use std::{
    io::{Read, Write},
    time::{Duration, Instant},
};
use windows_sys::Win32::System::{IO::*, Pipes::*};

const IO_LIMIT: Duration = Duration::from_secs(30);

struct Pipe {
    file: OwnedHandle,
    event: OwnedHandle,
    // The kernel retains this address until completion or cancellation.
    ov: Box<OVERLAPPED>,
}

impl Pipe {
    fn new(name: &str, platform: &Windows) -> io::Result<Self> {
        unsafe {
            let file = handle(CreateNamedPipeW(
                wide(name).as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_REJECT_REMOTE_CLIENTS,
                1,
                65536,
                65536,
                0,
                &platform.security,
            ))?;
            let event = handle(CreateEventW(null(), 1, 0, null()))?;
            let ov = Box::new(OVERLAPPED {
                hEvent: event.as_raw_handle(),
                ..Default::default()
            });
            Ok(Self { file, event, ov })
        }
    }

    // True means an overlapped operation is pending. A client may
    // already be connected by the time the server calls ConnectNamedPipe.
    fn connect(&mut self) -> io::Result<bool> {
        unsafe {
            check(ResetEvent(self.event.as_raw_handle()))?;
            if ConnectNamedPipe(self.file.as_raw_handle(), &mut *self.ov) == 0 {
                match GetLastError() {
                    ERROR_IO_PENDING => return Ok(true),
                    // A wake client may have opened and already closed.
                    ERROR_PIPE_CONNECTED | ERROR_NO_DATA => (),
                    e => return Err(io::Error::from_raw_os_error(e as i32)),
                }
            }
            check(SetEvent(self.event.as_raw_handle()))?;
            Ok(false)
        }
    }

    fn cancel(&mut self) {
        unsafe {
            CancelIoEx(self.file.as_raw_handle(), &*self.ov);
            let mut transferred = 0;
            GetOverlappedResult(self.file.as_raw_handle(), &*self.ov, &mut transferred, 1);
        }
    }
}

pub(super) struct Wake {
    pipe: Pipe,
    // Keep the installer's running marker alive through service shutdown.
    _running: OwnedHandle,
}

fn scoped_mutex_name(platform: &Windows, name: &str) -> Vec<u16> {
    if cfg!(test) {
        wide(format!("{name}.{}", platform.sid))
    } else {
        wide(name)
    }
}

impl Drop for Wake {
    fn drop(&mut self) {
        self.pipe.cancel();
    }
}

pub(super) fn acquire(platform: &Windows) -> io::Result<Instance<Wake>> {
    // Serialize election *and* publication so a simultaneous second launch
    // cannot observe a primary without its wake endpoint.
    unsafe {
        let mutex = handle(CreateMutexW(
            &platform.security,
            0,
            wide(format!(r"Local\Rovewire.{}", platform.sid)).as_ptr(),
        ))?;
        match WaitForSingleObject(mutex.as_raw_handle(), 5000) {
            WAIT_OBJECT_0 | WAIT_ABANDONED => (),
            WAIT_TIMEOUT => return Err(io::ErrorKind::TimedOut.into()),
            _ => return Err(io::Error::last_os_error()),
        }
        let result = elect(platform);
        check(ReleaseMutex(mutex.as_raw_handle()))?;
        result
    }
}

fn elect(platform: &Windows) -> io::Result<Instance<Wake>> {
    let name = format!(r"\\.\pipe\Rovewire.Wake.{}", platform.sid);
    let client = unsafe {
        CreateFileW(
            wide(&name).as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            null(),
            OPEN_EXISTING,
            SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            null_mut(),
        )
    };
    match handle(client) {
        Ok(_) => return Ok(Instance::Notified),
        Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
            return Ok(Instance::Notified);
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    // Publish Running before checking Maintenance. Setup does the reverse
    // before changing any files. Its own Setup mutex outlives maintenance
    // and must not block a launch from the finish page.
    let running = unsafe {
        handle(CreateMutexW(
            &platform.security,
            0,
            scoped_mutex_name(platform, r"Local\Rovewire.Desktop.Running").as_ptr(),
        ))?
    };
    let maintenance = scoped_mutex_name(platform, r"Local\Rovewire.Desktop.Maintenance");
    match unsafe {
        handle(OpenMutexW(
            SYNCHRONIZATION_SYNCHRONIZE,
            0,
            maintenance.as_ptr(),
        ))
    } {
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Rovewire is being installed or removed. Try again when setup finishes.",
            ));
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    let mut pipe = Pipe::new(&name, platform)?;
    pipe.connect()?;
    Ok(Instance::Primary(Wake {
        pipe,
        _running: running,
    }))
}

pub(super) struct Service {
    child: process::Child,
    data: Pipe,
    wake: Wake,
    startup: Instant,
    connected: bool,
    window: Option<window::Window>,
}

impl Service {
    pub(super) fn open_window(
        &mut self,
        layout: &Layout,
        launch: &WindowLaunch,
    ) -> io::Result<WindowWake<'static>> {
        let window = window::Window::start(layout, self.child.pid, launch)?;
        let wake = window.wake();
        self.window = Some(window);
        Ok(wake)
    }

    pub(super) fn spawn(
        platform: &Windows,
        wake: Wake,
        layout: &Layout,
        id: &str,
        token: &str,
    ) -> io::Result<Self> {
        let name = format!(r"\\.\pipe\Rovewire.Desktop.{id}");
        let data = Pipe::new(&name, platform)?;
        let child = process::spawn(layout, &name, token)?;
        Ok(Self {
            child,
            data,
            wake,
            startup: Instant::now() + IO_LIMIT,
            connected: false,
            window: None,
        })
    }
}

// Every pending read/write borrows a caller's buffer. Drain cancellation
// before returning the buffer, including on a timeout or callback unwind.
struct Pending<'a>(&'a mut Pipe);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

struct Transport<'a> {
    service: &'a mut Service,
    deadline: Option<Instant>,
    wake: Option<&'a mut dyn FnMut()>,
}

// A stop notification can arrive while the control reader is in a frame.
// Use independent OVERLAPPED state and never cancel that pending read.
fn notify_stop(file: &OwnedHandle, frame: &Frame) -> io::Result<()> {
    let mut bytes = Vec::new();
    ipc::write_frame(&mut bytes, frame)?;
    unsafe {
        let event = handle(CreateEventW(null(), 1, 0, null()))?;
        let mut ov = OVERLAPPED {
            hEvent: event.as_raw_handle(),
            ..Default::default()
        };
        let file = file.as_raw_handle();
        let mut n = 0;
        if WriteFile(
            file,
            bytes.as_ptr(),
            bytes.len() as u32,
            null_mut(),
            &mut ov,
        ) == 0
        {
            if GetLastError() != ERROR_IO_PENDING {
                return Err(io::Error::last_os_error());
            }
            if WaitForSingleObject(ov.hEvent, 5000) != WAIT_OBJECT_0 {
                CancelIoEx(file, &ov);
                GetOverlappedResult(file, &ov, &mut n, 1);
                return Err(io::ErrorKind::TimedOut.into());
            }
        }
        check(GetOverlappedResult(file, &ov, &mut n, 1))?;
        if n as usize != bytes.len() {
            return Err(io::ErrorKind::WriteZero.into());
        }
    }
    Ok(())
}

impl Transport<'_> {
    fn wait(&mut self) -> io::Result<usize> {
        let pending = Pending(&mut self.service.data);
        let pipe = &mut self.service.wake.pipe;
        let mut events = [
            pending.0.event.as_raw_handle(),
            self.service.child.process.as_raw_handle(),
            pipe.event.as_raw_handle(),
            null_mut(),
            null_mut(),
            null_mut(),
        ];
        loop {
            let window = self.service.window.as_mut();
            let mut count = if self.wake.is_some() { 3 } else { 2 };
            let mut deadline = self.deadline;
            if let Some(w) = &window {
                if self.wake.is_some() && w.stop.is_none() {
                    events[3..].copy_from_slice(&w.handles());
                    count = 6;
                }
                deadline = deadline.into_iter().chain(w.deadline).min();
            }
            let timeout = match deadline {
                None => INFINITE,
                Some(t) => t.saturating_duration_since(Instant::now()).as_millis() as u32,
            };
            if timeout == 0 {
                return Err(io::ErrorKind::TimedOut.into());
            }
            unsafe {
                match WaitForMultipleObjects(count, events.as_ptr(), 0, timeout) {
                    WAIT_OBJECT_0 => {
                        let mut n = 0;
                        check(GetOverlappedResult(
                            pending.0.file.as_raw_handle(),
                            &*pending.0.ov,
                            &mut n,
                            1,
                        ))?;
                        std::mem::forget(pending);
                        return Ok(n as usize);
                    }
                    1 => return Err(io::ErrorKind::BrokenPipe.into()),
                    2 => {
                        check(DisconnectNamedPipe(pipe.file.as_raw_handle()))?;
                        pipe.connect()?;
                        if let Some(wake) = &mut self.wake {
                            wake();
                        }
                    }
                    index @ 3..=5 => {
                        let w = window.ok_or(io::ErrorKind::InvalidData)?;
                        if let Some(frame) = w.signal(index - 3)? {
                            notify_stop(&pending.0.file, &frame)?;
                        }
                    }
                    WAIT_TIMEOUT => return Err(io::ErrorKind::TimedOut.into()),
                    _ => return Err(io::Error::last_os_error()),
                }
            }
        }
    }

    fn transfer(&mut self, started: i32) -> io::Result<usize> {
        if started == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
        }
        self.wait()
    }
}

impl Read for Transport<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let pipe = &mut self.service.data;
        let started = unsafe {
            ReadFile(
                pipe.file.as_raw_handle(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                null_mut(),
                &mut *pipe.ov,
            )
        };
        let n = self.transfer(started)?;
        self.deadline
            .get_or_insert_with(|| Instant::now() + IO_LIMIT);
        Ok(n)
    }
}
impl Write for Transport<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let pipe = &mut self.service.data;
        let started = unsafe {
            WriteFile(
                pipe.file.as_raw_handle(),
                buf.as_ptr(),
                buf.len() as u32,
                null_mut(),
                &mut *pipe.ov,
            )
        };
        self.transfer(started)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl OwnedService for Service {
    fn poll_window(&mut self) -> io::Result<()> {
        let Some(w) = &mut self.window else {
            return Ok(());
        };
        if w.deadline.is_some_and(|d| d <= Instant::now()) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if w.stop.is_some() {
            return Ok(());
        }
        let pipe = &mut self.wake.pipe;
        let [quit, ready, process] = w.handles();
        let events = [quit, ready, process, pipe.event.as_raw_handle()];
        unsafe {
            match WaitForMultipleObjects(4, events.as_ptr(), 0, 0) {
                index @ 0..=2 => {
                    if let Some(frame) = w.signal(index)? {
                        notify_stop(&self.data.file, &frame)?;
                    }
                }
                3 => {
                    check(DisconnectNamedPipe(pipe.file.as_raw_handle()))?;
                    pipe.connect()?;
                    w.wake()();
                }
                WAIT_TIMEOUT => (),
                _ => return Err(io::Error::last_os_error()),
            }
        }
        Ok(())
    }
    fn pending_input(&self) -> io::Result<bool> {
        let mut n = 0;
        unsafe {
            check(PeekNamedPipe(
                self.data.file.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                &mut n,
                null_mut(),
            ))?;
        }
        Ok(n > 0)
    }
    fn receive(&mut self, starting: bool, wake: &mut dyn FnMut()) -> io::Result<Frame> {
        let deadline = starting.then_some(self.startup);
        let mut io = Transport {
            service: self,
            deadline,
            wake: Some(wake),
        };
        if !io.service.connected {
            if io.service.data.connect()? {
                io.wait()?;
            }
            let mut pid = 0;
            unsafe {
                check(GetNamedPipeClientProcessId(
                    io.service.data.file.as_raw_handle(),
                    &mut pid,
                ))?;
            }
            if pid != io.service.child.pid {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            io.service.connected = true;
        }
        ipc::read_frame(io)
    }
    fn send(&mut self, frame: &Frame) -> io::Result<()> {
        ipc::write_frame(
            Transport {
                service: self,
                deadline: Some(Instant::now() + IO_LIMIT),
                wake: None,
            },
            frame,
        )
    }
    fn accepts_shutdown(&self, id: Option<&str>) -> bool {
        self.window.as_ref().and_then(|w| w.stop.as_deref()) == id
    }
    fn finish(self) -> io::Result<()> {
        match unsafe { WaitForSingleObject(self.child.process.as_raw_handle(), 5000) } {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                unsafe {
                    check(GetExitCodeProcess(
                        self.child.process.as_raw_handle(),
                        &mut code,
                    ))?;
                }
                if code == 0 {
                    if let Some(w) = self.window {
                        w.finish()?;
                    }
                    Ok(())
                } else {
                    Err(io::Error::other(format!(
                        "Local Service exited with status {code}"
                    )))
                }
            }
            WAIT_TIMEOUT => Err(io::ErrorKind::TimedOut.into()),
            _ => Err(io::Error::last_os_error()),
        }
    }
}
