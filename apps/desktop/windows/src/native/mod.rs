mod capabilities;
mod pipe;
mod process;

use rovewire_desktop_launcher::{
    adapters::CacheAction,
    layout::Layout,
    lifecycle,
    platform::{DesktopPlatform, FileIdentity, Instance},
};
use std::{
    ffi::{OsStr, OsString},
    io,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, *},
    Storage::FileSystem::*,
    System::{Com::*, Threading::*},
    UI::{Shell::*, WindowsAndMessaging::SW_SHOWNORMAL},
};

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn handle(h: HANDLE) -> io::Result<OwnedHandle> {
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(h) })
    }
}

fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}

// The caller supplies a live NUL-terminated system allocation.
unsafe fn string(ptr: *const u16) -> OsString {
    let mut n = 0;
    unsafe {
        while *ptr.add(n) != 0 {
            n += 1;
        }
        OsString::from_wide(std::slice::from_raw_parts(ptr, n))
    }
}

fn current_sid() -> io::Result<String> {
    unsafe {
        let mut token = null_mut();
        check(OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY,
            &mut token,
        ))?;
        let token = handle(token)?;
        let mut size = 0;
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size);
        let mut storage = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        let info = storage.as_mut_ptr().cast::<TOKEN_USER>();
        check(GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            info.cast(),
            size,
            &mut size,
        ))?;
        let mut text = null_mut();
        check(ConvertSidToStringSidW((*info).User.Sid, &mut text))?;
        let value = string(text);
        LocalFree(text.cast());
        Ok(value.to_string_lossy().into_owned())
    }
}

struct Windows {
    sid: String,
    security: SECURITY_ATTRIBUTES,
}

impl Windows {
    fn new() -> io::Result<Self> {
        let sid = current_sid()?;
        let mut security = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            ..Default::default()
        };
        let descriptor = wide(format!("D:P(A;;GA;;;{sid})"));
        unsafe {
            check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
                descriptor.as_ptr(),
                SDDL_REVISION_1,
                &mut security.lpSecurityDescriptor,
                null_mut(),
            ))?;
        }
        Ok(Self { sid, security })
    }
}

impl Drop for Windows {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.security.lpSecurityDescriptor);
        }
    }
}

fn discovery_drives(drive_type: impl Fn(&[u16; 4]) -> u32) -> impl Fn(&Path) -> bool {
    use std::path::{Component, Prefix};

    // Keep the snapshot local to this scan. A drive letter can be remapped
    // between scans, and many discovery rules can visit the same volume.
    let drives = [const { std::cell::OnceCell::<bool>::new() }; 26];
    move |path: &Path| {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return false;
        };
        let letter = letter.to_ascii_uppercase();
        *drives[usize::from(letter - b'A')].get_or_init(|| {
            // GetDriveTypeW requires a trailing separator. Accept only known
            // local media, never DRIVE_REMOTE, DRIVE_UNKNOWN or DRIVE_NO_ROOT_DIR.
            const DRIVE_REMOVABLE: u32 = 2;
            const DRIVE_FIXED: u32 = 3;
            const DRIVE_CDROM: u32 = 5;
            const DRIVE_RAMDISK: u32 = 6;
            let root = [u16::from(letter), b':' as u16, b'\\' as u16, 0];
            matches!(
                drive_type(&root),
                DRIVE_REMOVABLE | DRIVE_FIXED | DRIVE_CDROM | DRIVE_RAMDISK
            )
        })
    }
}

impl DesktopPlatform for Windows {
    fn worker() -> io::Result<Self> {
        Self::new()
    }
    fn picker(&self, method: &str) -> io::Result<Option<PathBuf>> {
        capabilities::pick(method)
    }
    fn system_paths(&self, s: &rovewire_desktop_launcher::platform::Metadata) -> Vec<PathBuf> {
        capabilities::paths(s)
    }
    fn discovery_drive_filter(&self) -> impl Fn(&Path) -> bool {
        discovery_drives(|root| unsafe { GetDriveTypeW(root.as_ptr()) })
    }
    fn sha256(&self, b: &[u8]) -> io::Result<String> {
        capabilities::hash(b)
    }
    fn download(&self, url: &str, sink: &mut dyn FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
        capabilities::download(url, sink)
    }
    type Guard = pipe::Wake;
    type Service = pipe::Service;

    fn user_data_dir(&self) -> io::Result<PathBuf> {
        unsafe {
            let mut path = null_mut();
            let hr = SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, null_mut(), &mut path);
            if hr < 0 {
                return Err(io::Error::from_raw_os_error(hr));
            }
            let dir = PathBuf::from(string(path));
            CoTaskMemFree(path.cast());
            Ok(dir.join("Rovewire"))
        }
    }

    fn file_identity(&self, path: &Path) -> io::Result<FileIdentity> {
        unsafe {
            let file = handle(CreateFileW(
                wide(path).as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            ))?;
            let mut id = FILE_ID_INFO::default();
            if let Err(error) = check(GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                (&mut id as *mut FILE_ID_INFO).cast(),
                size_of::<FILE_ID_INFO>() as u32,
            )) {
                // Some redirectors (including WSL) expose only the 64-bit
                // file index. Query the original handle, never reopen by name.
                if !matches!(
                    error.raw_os_error().map(|v| v as u32),
                    Some(ERROR_NOT_SUPPORTED | ERROR_INVALID_FUNCTION | ERROR_INVALID_PARAMETER)
                ) {
                    return Err(error);
                }
                let mut info = BY_HANDLE_FILE_INFORMATION::default();
                check(GetFileInformationByHandle(file.as_raw_handle(), &mut info))?;
                id.VolumeSerialNumber = u64::from(info.dwVolumeSerialNumber);
                id.FileId.Identifier[..4].copy_from_slice(&info.nFileIndexLow.to_le_bytes());
                id.FileId.Identifier[4..8].copy_from_slice(&info.nFileIndexHigh.to_le_bytes());
                id.FileId.Identifier[8..].fill(0);
            }
            if id.FileId.Identifier == [0; 16] {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(FileIdentity {
                volume: id.VolumeSerialNumber,
                file: id.FileId.Identifier,
            })
        }
    }

    fn acquire_instance(&self) -> io::Result<Instance<Self::Guard>> {
        pipe::acquire(self)
    }

    fn open_browser(&self, url: &str) -> io::Result<()> {
        unsafe {
            let result = ShellExecuteW(
                null_mut(),
                wide("open").as_ptr(),
                wide(url).as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            );
            if result as usize <= 32 {
                return Err(io::Error::other("ShellExecuteW failed"));
            }
        }
        Ok(())
    }

    fn spawn_owned(
        &self,
        guard: Self::Guard,
        layout: &Layout,
        id: &str,
        token: &str,
    ) -> io::Result<Self::Service> {
        pipe::Service::spawn(self, guard, layout, id, token)
    }
}

fn cache_file(file: &std::fs::File, action: CacheAction) -> io::Result<()> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // Only use the live handle held by the launcher. Never clear attributes
    // through a path shared with another file name.
    unsafe {
        check(GetFileInformationByHandle(file.as_raw_handle(), &mut info))?;
    }
    let directory = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (!directory
            && (info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_READONLY == 0))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // Directory enumeration misses named data streams. A fresh extraction
    // has only the unnamed data stream on files and none on directories.
    let mut streams = [FILE_STREAM_INFO::default(); 2];
    let query = unsafe {
        check(GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileStreamInfo,
            streams.as_mut_ptr().cast(),
            size_of::<[FILE_STREAM_INFO; 2]>() as u32,
        ))
    };
    let only_default =
        streams[0].NextEntryOffset == 0 && (!directory || streams[0].StreamNameLength == 0);
    match query {
        Err(e) if directory && e.raw_os_error() == Some(ERROR_HANDLE_EOF as i32) => {}
        Err(e) => return Err(e),
        Ok(()) if only_default => {}
        Ok(()) => return Err(io::ErrorKind::InvalidData.into()),
    }
    if let CacheAction::Remove = action {
        let disposition = FILE_DISPOSITION_INFO_EX {
            Flags: FILE_DISPOSITION_FLAG_DELETE
                | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
                | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
        };
        unsafe {
            check(SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfoEx,
                (&disposition as *const FILE_DISPOSITION_INFO_EX).cast(),
                size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
            ))?;
        }
    }
    Ok(())
}

pub(super) fn run() -> io::Result<()> {
    unsafe {
        let hr = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED as u32);
        if hr < 0 {
            return Err(io::Error::from_raw_os_error(hr));
        }
        let result = Windows::new()
            .and_then(|platform| lifecycle::launch_with_removal(&platform, cache_file));
        CoUninitialize();
        result
    }
}

#[test]
fn discovery_queries_each_drive_root_once_per_scan_and_skips_unknown_media() {
    use std::cell::Cell;

    let queries = Cell::new(0);
    let mapped = Cell::new(true);
    let classify = |root: &[u16; 4]| {
        assert_eq!(&root[1..], &[b':' as u16, b'\\' as u16, 0]);
        queries.set(queries.get() + 1);
        match root[0] as u8 {
            b'Z' if mapped.get() => 4,
            b'C' | b'Z' => 3,
            b'D' => 2,
            b'E' => 5,
            b'R' => 6,
            b'X' => 0,
            b'Y' => 1,
            _ => panic!("unexpected drive query"),
        }
    };
    let local = discovery_drives(classify);
    assert!(!local(Path::new(r"\\server\share\bin")));
    assert!(!local(Path::new(r"\\wsl.localhost\Ubuntu\bin")));
    assert_eq!(queries.get(), 0);
    assert!(!local(Path::new(r"z:\tools")));
    assert!(!local(Path::new("Z:/other/bin")));
    assert_eq!(queries.get(), 1);
    for path in [r"C:\tools", r"D:\portable", r"E:\app", r"R:\bin"] {
        assert!(local(Path::new(path)));
    }
    for path in [r"X:\tools", r"Y:\app"] {
        assert!(!local(Path::new(path)));
    }
    assert_eq!(queries.get(), 7);
    mapped.set(false);
    assert!(discovery_drives(classify)(Path::new(r"Z:\tools")));
    assert_eq!(queries.get(), 8);
}

#[cfg(test)]
mod tests;
