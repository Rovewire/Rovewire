use crate::{ipc::Frame, layout::Layout};
pub use serde_json::Value as Metadata;
use std::{
    io,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileIdentity {
    pub volume: u64,
    pub file: [u8; 16],
}

pub enum Instance<G> {
    Primary(G),
    Notified,
}

/// Drop must revoke ownership of the entire tree even on a transport failure.
pub trait OwnedService {
    // Native work (including a user-operated picker) may outlive the
    // window. Poll host events while the control pipe has no readable data.
    fn poll_window(&mut self) -> io::Result<()> {
        Ok(())
    }
    fn pending_input(&self) -> io::Result<bool> {
        Ok(false)
    }
    /// Bound the initial handshake and surface child exit even before connect.
    fn receive(&mut self, starting: bool, wake: &mut dyn FnMut()) -> io::Result<Frame>;
    fn send(&mut self, frame: &Frame) -> io::Result<()>;
    /// Allow a bounded grace period after the shutdown reply, then reap the tree.
    fn finish(self) -> io::Result<()>;
    fn accepts_shutdown(&self, id: Option<&str>) -> bool {
        id.is_none()
    }
}

/// Never format or persist these per-launch values.
pub struct WindowLaunch {
    pub endpoint: String,
    pub ticket: String,
}
pub type WindowWake<'a> = Box<dyn Fn() + 'a>;

pub trait DesktopPlatform {
    /// Construct thread-local platform state without transferring OS handles.
    fn worker() -> io::Result<Self>
    where
        Self: Sized;
    type Guard;
    type Service: OwnedService;

    fn picker(&self, _method: &str) -> io::Result<Option<PathBuf>> {
        Err(io::ErrorKind::Unsupported.into())
    }
    fn system_paths(&self, _source: &serde_json::Value) -> Vec<PathBuf> {
        vec![]
    }
    /// Per-scan drive classification for automatic discovery, before any
    /// candidate is opened. Platforms without drive letters need no filter.
    fn discovery_drive_filter(&self) -> impl Fn(&Path) -> bool
    where
        Self: Sized,
    {
        |_: &Path| true
    }
    fn sha256(&self, _bytes: &[u8]) -> io::Result<String> {
        Err(io::ErrorKind::Unsupported.into())
    }
    fn download(
        &self,
        _url: &str,
        _sink: &mut dyn FnMut(&[u8]) -> io::Result<()>,
    ) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }
    fn user_data_dir(&self) -> io::Result<PathBuf>;
    fn file_identity(&self, path: &Path) -> io::Result<FileIdentity>;
    fn acquire_instance(&self) -> io::Result<Instance<Self::Guard>>;
    fn open_window(
        &self,
        layout: &Layout,
        service: &mut Self::Service,
        launch: &WindowLaunch,
    ) -> io::Result<WindowWake<'_>>;
    /// Deliver the token only through a private inherited handle.
    fn spawn_owned(
        &self,
        guard: Self::Guard,
        layout: &Layout,
        instance_id: &str,
        token: &str,
    ) -> io::Result<Self::Service>;
}
