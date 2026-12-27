use super::*;
use std::{fs::File, io::Write};
use windows_sys::Win32::System::{JobObjects::*, Pipes::CreatePipe};

pub(super) struct Child {
    pub process: OwnedHandle,
    pub pid: u32,
    // The launcher is the sole job handle owner. Closing it also kills any
    // surviving grandchildren, including after an unexpected launcher exit.
    _job: OwnedHandle,
}

fn job() -> io::Result<OwnedHandle> {
    unsafe {
        let job = handle(CreateJobObjectW(null(), null()))?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&info) as u32,
        ))?;
        Ok(job)
    }
}

struct Attributes(Vec<usize>);
impl Attributes {
    fn new() -> io::Result<Self> {
        let mut size = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
            let mut buf = vec![0usize; size.div_ceil(size_of::<usize>())];
            check(InitializeProcThreadAttributeList(
                buf.as_mut_ptr().cast(),
                2,
                0,
                &mut size,
            ))?;
            Ok(Self(buf))
        }
    }

    // Values must stay live through CreateProcessW and DeleteProcThreadAttributeList.
    unsafe fn set(&mut self, key: u32, handles: &[HANDLE]) -> io::Result<()> {
        unsafe {
            check(UpdateProcThreadAttribute(
                self.0.as_mut_ptr().cast(),
                0,
                key as usize,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null(),
            ))
        }
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast());
        }
    }
}

// Node resolves its entry module using DOS/UNC paths. Passing Rust's
// canonical verbatim drive prefix makes Node try to lstat the bare drive.
fn node_path(path: &Path) -> PathBuf {
    use std::path::{Component, Prefix};
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return path.to_owned();
    };
    let root = match prefix.kind() {
        Prefix::VerbatimDisk(drive) => PathBuf::from(format!("{}:\\", drive as char)),
        Prefix::VerbatimUNC(server, share) => Path::new(r"\\").join(server).join(share),
        _ => return path.to_owned(),
    };
    root.join(
        parts
            .skip_while(|p| matches!(p, Component::RootDir))
            .collect::<PathBuf>(),
    )
}

// Arguments are paths from the layout or a launcher-generated pipe name.
// Quote trailing backslashes even when the program is at a volume root.
fn command(layout: &Layout, pipe: &str) -> io::Result<Vec<u16>> {
    let mut line = OsString::new();
    for arg in [
        node_path(&layout.node()),
        node_path(&layout.service()),
        "--program-root".into(),
        node_path(layout.program()),
        "--user-data-root".into(),
        node_path(layout.data()),
        "--desktop-pipe".into(),
        pipe.into(),
        "--auth-fd".into(),
        "0".into(),
    ] {
        let units = arg.as_os_str().encode_wide();
        if units.clone().any(|c| c == 0 || c == 34) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        if !line.is_empty() {
            line.push(" ");
        }
        line.push("\"");
        line.push(&arg);
        for _ in units
            .collect::<Vec<_>>()
            .iter()
            .rev()
            .take_while(|c| **c == 92)
        {
            line.push("\\");
        }
        line.push("\"");
    }
    Ok(wide(line))
}

fn environment() -> Vec<u16> {
    let mut block = Vec::new();
    for (key, value) in std::env::vars_os() {
        // Do not preload user-specified JS or enable Node inspector/log hooks.
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("NODE_")
        {
            continue;
        }
        block.extend(
            key.encode_wide()
                .chain([61])
                .chain(value.encode_wide())
                .chain([0]),
        );
    }
    block.push(0);
    block
}

pub(super) fn spawn(layout: &Layout, pipe: &str, token: &str) -> io::Result<Child> {
    start(
        &layout.node(),
        layout.data(),
        command(layout, pipe)?,
        token,
        &[],
    )
}

pub(super) fn window(
    program: &Path,
    data: &Path,
    input: &str,
    events: &[HANDLE],
) -> io::Result<Child> {
    let path = node_path(program);
    let mut line = OsString::from("\"");
    line.push(path);
    line.push("\"");
    start(program, data, wide(line), input, events)
}

fn start(
    program: &Path,
    cwd: &Path,
    mut args: Vec<u16>,
    input: &str,
    events: &[HANDLE],
) -> io::Result<Child> {
    let job = job()?;
    unsafe {
        let mut read = null_mut();
        let mut write = null_mut();
        let inherit = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        };
        check(CreatePipe(&mut read, &mut write, &inherit, 0))?;
        let stdin = handle(read)?;
        let mut secret = File::from(handle(write)?);
        check(SetHandleInformation(
            secret.as_raw_handle(),
            HANDLE_FLAG_INHERIT,
            0,
        ))?;
        let output = handle(CreateFileW(
            wide("NUL").as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &inherit,
            OPEN_EXISTING,
            0,
            null_mut(),
        ))?;
        let mut handles = vec![stdin.as_raw_handle(), output.as_raw_handle()];
        handles.extend_from_slice(events);
        let jobs = [job.as_raw_handle()];
        let mut attrs = Attributes::new()?;
        attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
        // Assign at creation, before Node can execute or spawn a descendant.
        attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of_val(&startup) as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[1];
        startup.lpAttributeList = attrs.0.as_mut_ptr().cast();
        let mut info = PROCESS_INFORMATION::default();
        check(CreateProcessW(
            wide(program).as_ptr(),
            args.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            environment().as_ptr().cast(),
            wide(cwd).as_ptr(),
            &startup.StartupInfo,
            &mut info,
        ))?;
        let process = handle(info.hProcess)?;
        drop(handle(info.hThread)?);
        secret.write_all(input.as_bytes())?;
        Ok(Child {
            process,
            pid: info.dwProcessId,
            _job: job,
        })
    }
}
