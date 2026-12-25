//! Read only the local target of an installed application's Start Menu link.
//! MS-SHLLINK 2.1–2.3. No shell resolution, environment or argument parsing.
use super::{Scope, same};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
};

fn number(bytes: &[u8], offset: usize) -> Option<usize> {
    Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?) as usize)
}

fn field(info: &[u8], header: usize, offset: usize, wide: bool) -> Option<String> {
    let start = number(info, offset)?;
    if start < header {
        return None;
    }
    let data = info.get(start..)?;
    if wide {
        let mut units = Vec::new();
        for pair in data.chunks_exact(2) {
            let unit = u16::from_le_bytes([pair[0], pair[1]]);
            if unit == 0 {
                return String::from_utf16(&units).ok();
            }
            units.push(unit);
        }
        None
    } else {
        // Non-ASCII ANSI paths depend on the system code page. Only use
        // those paths when the link supplies the Unicode form above.
        let end = data.iter().position(|&b| b == 0)?;
        data[..end]
            .is_ascii()
            .then(|| String::from_utf8_lossy(&data[..end]).into_owned())
    }
}

pub(super) fn target(scope: Scope<'_>, mut input: impl Read + Seek) -> Option<PathBuf> {
    const CLSID: [u8; 16] = [1, 20, 2, 0, 0, 0, 0, 0, 192, 0, 0, 0, 0, 0, 0, 70];
    let mut header = [0; 76];
    input.read_exact(&mut header).ok()?;
    let flags = number(&header, 20)?;
    if number(&header, 0)? != header.len() || header[4..20] != CLSID || flags & 0x102 != 2 {
        return None;
    }
    if flags & 1 != 0 {
        let mut bytes = [0; 2];
        input.read_exact(&mut bytes).ok()?;
        input
            .seek(SeekFrom::Current(u16::from_le_bytes(bytes).into()))
            .ok()?;
    }
    let mut len = [0; 4];
    input.read_exact(&mut len).ok()?;
    let len = u32::from_le_bytes(len) as usize;
    if !(28..=65536).contains(&len) {
        return None;
    }
    let mut info = vec![0; len];
    input.read_exact(&mut info[4..]).ok()?;
    let size = number(&info, 4)?;
    if number(&info, 8)? != 1 || size > len || (size != 28 && size < 36) {
        return None;
    }
    let wide = size >= 36 && number(&info, 28)? != 0;
    let mut path = field(&info, size, if wide { 28 } else { 16 }, wide)?;
    path.push_str(&field(&info, size, if wide { 32 } else { 24 }, wide)?);
    let path = PathBuf::from(path);
    scope.allows(&path).then_some(path)
}

pub(super) fn install_roots(
    scope: Scope<'_>,
    executable: &str,
    location: &dyn Fn(&str) -> PathBuf,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let Some(name) = executable.strip_suffix(".exe") else {
        return roots;
    };
    for folder in ["${APPDATA}", "${ProgramData}"] {
        let menu = location(folder).join("Microsoft/Windows/Start Menu/Programs");
        for link in [format!("{name}.lnk"), format!("{name}/{name}.lnk")] {
            if let Some(path) = scope.owned_file(&menu, &link)
                && let Ok(file) = File::open(path)
                && let Some(exe) = target(scope, file)
                && same(&exe, executable)
                && let Some(root) = exe.parent()
            {
                roots.push(root.to_owned());
            }
        }
    }
    roots
}
