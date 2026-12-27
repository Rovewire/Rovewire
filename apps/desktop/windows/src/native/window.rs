//! Only local event handles express window lifecycle changes. A disconnected
//! renderer may restart once without closing its independently owned service.
use super::*;
use rovewire_desktop_launcher::ipc::{self, Frame};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

const START: Duration = Duration::from_secs(30);
const STOP: Duration = Duration::from_secs(50);

fn event() -> io::Result<OwnedHandle> {
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    unsafe { handle(CreateEventW(&security, 0, 0, null())) }
}

pub(super) struct Window {
    process: process::Child,
    program: PathBuf,
    data: PathBuf,
    // Only ever copied to the child through its inherited bootstrap pipe.
    input: String,
    events: Arc<[OwnedHandle; 4]>,
    retry: bool,
    pub deadline: Option<Instant>,
    pub stop: Option<String>,
}

impl Window {
    pub(super) fn start(layout: &Layout, service: u32, launch: &WindowLaunch) -> io::Result<Self> {
        let events = Arc::new([event()?, event()?, event()?, event()?]);
        let raw = events.each_ref().map(AsRawHandle::as_raw_handle);
        let [wake, ready, quit, done] = raw.map(|h| h as usize);
        let input = format!(
            "RW2 {service} {} {} {wake} {ready} {quit} {done}",
            launch.endpoint, launch.ticket
        );
        let program = layout.window();
        let data = layout.data().to_owned();
        let process = process::window(&program, &data, &input, &raw)?;
        Ok(Self {
            process,
            program,
            data,
            input,
            events,
            retry: true,
            deadline: Some(Instant::now() + START),
            stop: None,
        })
    }

    pub(super) fn wake(&self) -> WindowWake<'static> {
        let events = self.events.clone();
        Box::new(move || unsafe {
            SetEvent(events[0].as_raw_handle());
        })
    }

    pub(super) fn handles(&self) -> [HANDLE; 3] {
        [
            self.events[2].as_raw_handle(),
            self.events[1].as_raw_handle(),
            self.process.process.as_raw_handle(),
        ]
    }

    pub(super) fn signal(&mut self, index: u32) -> io::Result<Option<Frame>> {
        match index {
            0 => {
                let id = ipc::random_hex()?;
                self.stop = Some(id.clone());
                self.deadline = Some(Instant::now() + STOP);
                return Ok(Some(Frame::Stop { id }));
            }
            1 => self.deadline = None,
            2 if self.retry => {
                self.retry = false;
                let raw = self.events.each_ref().map(AsRawHandle::as_raw_handle);
                for &h in &raw[1..] {
                    unsafe {
                        check(ResetEvent(h))?;
                    }
                }
                self.process = process::window(&self.program, &self.data, &self.input, &raw)?;
                self.deadline = Some(Instant::now() + START);
            }
            _ => return Err(io::ErrorKind::BrokenPipe.into()),
        }
        Ok(None)
    }

    pub(super) fn finish(&self) -> io::Result<()> {
        unsafe {
            check(SetEvent(self.events[3].as_raw_handle()))?;
            if WaitForSingleObject(self.process.process.as_raw_handle(), 5000) != WAIT_OBJECT_0 {
                return Err(io::ErrorKind::TimedOut.into());
            }
            let mut code = 0;
            check(GetExitCodeProcess(
                self.process.process.as_raw_handle(),
                &mut code,
            ))?;
            if code != 0 {
                return Err(io::Error::other("Window did not exit cleanly"));
            }
        }
        Ok(())
    }
}
