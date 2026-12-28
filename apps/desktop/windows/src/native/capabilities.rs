use super::*;
use rovewire_desktop_launcher::platform::Metadata;
use windows_sys::Win32::{
    Networking::WinHttp::*, Security::Cryptography::*, Storage::Packaging::Appx::*,
    System::Registry::*, UI::Controls::Dialogs::*,
};

pub(super) fn paths(s: &Metadata) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut buf = vec![0u16; 32768];
    let name = s["name"].as_str().unwrap();
    unsafe {
        if s["type"] == "app_paths" {
            let key = wide(format!(
                r"Software\Microsoft\Windows\CurrentVersion\App Paths\{name}"
            ));
            for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
                let mut n = 65536;
                if RegGetValueW(
                    hive,
                    key.as_ptr(),
                    null(),
                    RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
                    null_mut(),
                    buf.as_mut_ptr().cast(),
                    &mut n,
                ) == 0
                {
                    paths.push(PathBuf::from(string(buf.as_ptr())))
                }
            }
        } else {
            let family = wide(format!("{name}_{}", s["publisher_id"].as_str().unwrap()));
            let mut names = [null_mut(); 128];
            let mut n = names.len() as u32;
            let mut size = buf.len() as u32;
            if GetPackagesByPackageFamily(
                family.as_ptr(),
                &mut n,
                names.as_mut_ptr(),
                &mut size,
                buf.as_mut_ptr(),
            ) == 0
            {
                for full in &names[..n as usize] {
                    let mut path = vec![0u16; 32768];
                    let mut len = path.len() as u32;
                    if GetPackagePathByFullName(*full, &mut len, path.as_mut_ptr()) == 0 {
                        paths.push(
                            PathBuf::from(string(path.as_ptr())).join(s["entry"].as_str().unwrap()),
                        )
                    }
                }
            }
        }
    }
    paths
}
pub(super) fn pick(method: &str) -> io::Result<Option<PathBuf>> {
    let mut buf = vec![0u16; 32768];
    unsafe {
        if method == "picker.workspace" {
            let title = wide("添加工作区，允许已连接的 Agent 读写此文件夹");
            let info = BROWSEINFOW {
                lpszTitle: title.as_ptr(),
                ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE,
                ..Default::default()
            };
            let id = SHBrowseForFolderW(&info);
            if id.is_null() {
                return Ok(None);
            }
            // Ask the shell for an allocated filesystem path. The older
            // SHGetPathFromIDListW contract has no buffer length parameter.
            let mut path = null_mut();
            let hr = SHGetNameFromIDList(id, SIGDN_FILESYSPATH, &mut path);
            CoTaskMemFree(id.cast());
            if hr < 0 || path.is_null() {
                return Err(io::Error::from_raw_os_error(hr));
            }
            let value = string(path);
            CoTaskMemFree(path.cast());
            return Ok(Some(value.into()));
        } else {
            let filter = wide(if method == "picker.adapter" {
                "Adapter ZIP\0*.zip\0"
            } else {
                "Agent\0*.exe;*.cmd;*.ps1;*.js;package.json\0所有文件\0*.*\0"
            });
            let mut info = OPENFILENAMEW {
                lStructSize: size_of::<OPENFILENAMEW>() as u32,
                lpstrFilter: filter.as_ptr(),
                lpstrFile: buf.as_mut_ptr(),
                nMaxFile: buf.len() as u32,
                Flags: OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER,
                ..Default::default()
            };
            if GetOpenFileNameW(&mut info) == 0 {
                return if CommDlgExtendedError() == 0 {
                    Ok(None)
                } else {
                    Err(io::ErrorKind::Other.into())
                };
            }
        }
        Ok(Some(string(buf.as_ptr()).into()))
    }
}
pub(super) fn hash(data: &[u8]) -> io::Result<String> {
    let mut out = [0; 32];
    if unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            null(),
            0,
            data.as_ptr(),
            data.len() as u32,
            out.as_mut_ptr(),
            32,
        )
    } < 0
    {
        return Err(io::ErrorKind::Other.into());
    }
    Ok(out.iter().map(|b| format!("{b:02x}")).collect())
}
struct Internet(HANDLE);
impl Internet {
    fn new(h: HANDLE) -> io::Result<Self> {
        if h.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(h))
        }
    }
}
impl Drop for Internet {
    fn drop(&mut self) {
        unsafe {
            WinHttpCloseHandle(self.0);
        }
    }
}
pub(super) fn download(url: &str, sink: &mut dyn FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
    let path = url
        .strip_prefix("https://github.com/")
        .ok_or(io::ErrorKind::InvalidInput)?;
    fetch(
        "github.com",
        443,
        &format!("/{path}"),
        WINHTTP_FLAG_SECURE,
        sink,
    )
}
pub(super) fn fetch(
    host: &str,
    port: u16,
    path: &str,
    flags: u32,
    sink: &mut dyn FnMut(&[u8]) -> io::Result<()>,
) -> io::Result<()> {
    unsafe {
        let session = Internet::new(WinHttpOpen(
            wide("Rovewire/1").as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        ))?;
        check(WinHttpSetTimeouts(session.0, 10000, 10000, 15000, 15000))?;
        let conn = Internet::new(WinHttpConnect(session.0, wide(host).as_ptr(), port, 0))?;
        let req = Internet::new(WinHttpOpenRequest(
            conn.0,
            wide("GET").as_ptr(),
            wide(path).as_ptr(),
            null(),
            null(),
            null(),
            flags,
        ))?;
        check(WinHttpSendRequest(req.0, null(), 0, null(), 0, 0, 0))?;
        check(WinHttpReceiveResponse(req.0, null_mut()))?;
        let mut status = 0u32;
        let mut size = 4;
        check(WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut size,
            null_mut(),
        ))?;
        if status != 200 {
            return Err(io::Error::other("download failed"));
        }
        let mut buf = [0u8; 16384];
        loop {
            let mut n = 0;
            check(WinHttpReadData(
                req.0,
                buf.as_mut_ptr().cast(),
                buf.len() as u32,
                &mut n,
            ))?;
            if n == 0 {
                return Ok(());
            }
            sink(&buf[..n as usize])?
        }
    }
}
#[test]
fn winhttp_loopback_and_sha256() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    let sender = std::thread::spawn(move || {
        let (mut s, _) = server.accept().unwrap();
        let mut buf = [0; 4096];
        assert!(s.read(&mut buf).unwrap() > 0);
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc")
            .unwrap();
    });
    let mut data = vec![];
    fetch("127.0.0.1", port, "/", 0, &mut |b| {
        data.extend_from_slice(b);
        Ok(())
    })
    .unwrap();
    sender.join().unwrap();
    assert_eq!(
        hash(&data).unwrap(),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}
