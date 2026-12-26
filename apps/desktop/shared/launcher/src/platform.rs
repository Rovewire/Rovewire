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
    /// Bound the initial handshake and surface child exit even before connect.
    fn pending_input(&self) -> io::Result<bool> {
        Ok(false)
    }
    fn receive(&mut self, starting: bool, wake: &mut dyn FnMut()) -> io::Result<Frame>;
    fn send(&mut self, frame: &Frame) -> io::Result<()>;
    /// Allow a bounded grace period after the shutdown reply, then reap the tree.
    fn finish(self) -> io::Result<()>;
}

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
    fn open_browser(&self, url: &str) -> io::Result<()>;
    /// Deliver the token only through a private inherited handle.
    fn spawn_owned(
        &self,
        guard: Self::Guard,
        layout: &Layout,
        instance_id: &str,
        token: &str,
    ) -> io::Result<Self::Service>;
}
