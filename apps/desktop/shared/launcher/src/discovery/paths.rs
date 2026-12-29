//! The picker authorizes one UNC share. Neither a configured location nor a
//! link found during automatic discovery can grant access to a share.
use super::{DesktopPlatform, same};
use std::path::{Path, PathBuf};
use std::{fs, io::Read};

// Per automatic scan only. A directory observation is a hint for rejecting
// missing candidates, never permission to resolve a link or open a file.
pub(super) struct Batch<'a> {
    local_drive: &'a dyn Fn(&Path) -> bool,
    #[cfg(any(windows, test))]
    prefixes: std::cell::RefCell<std::collections::HashMap<std::ffi::OsString, bool>>,
}

impl<'a> Batch<'a> {
    pub(super) fn new(local_drive: &'a dyn Fn(&Path) -> bool) -> Self {
        Self {
            local_drive,
            #[cfg(any(windows, test))]
            prefixes: Default::default(),
        }
    }

    #[cfg(any(windows, test))]
    fn may_exist(&self, parts: &[&Path]) -> bool {
        let mut prefixes = self.prefixes.borrow_mut();
        for part in parts.iter().rev() {
            // Do not fold case or normalize separators. Case-sensitive
            // directories can have distinct entries on the same volume.
            let key = part.as_os_str();
            if let Some(&present) = prefixes.get(key) {
                if !present {
                    return false;
                }
                continue;
            }
            let present = match fs::symlink_metadata(part) {
                Ok(info) if info.is_dir() && !reparse(&info) => true,
                Ok(_) => return true, // Leaf or link: run the full walk.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Err(_) => return false,
            };
            // Bound storage for deep or very long paths without limiting discovery.
            if prefixes.len() < 2048 && key.len() <= 4096 {
                prefixes.insert(key.to_owned(), present);
            }
            if !present {
                return false;
            }
        }
        true
    }
}

#[cfg(windows)]
fn reparse(info: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    info.file_attributes() & 0x400 != 0
}

#[cfg(all(test, not(windows)))]
fn reparse(info: &fs::Metadata) -> bool {
    info.is_symlink()
}

#[derive(Clone, Copy)]
pub(super) enum Scope<'a> {
    Automatic(&'a Batch<'a>),
    // A picked or remembered drive path may deliberately use a mapped drive.
    Local,
    Share(&'a str),
}

fn component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.eq_ignore_ascii_case("_npx")
        || name.contains(['<', '>', ':', '"', '|', '?', '*'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    !["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(*prefix)
            .is_some_and(|n| n.chars().count() == 1 && "123456789¹²³".contains(n))
    })
}

pub(super) fn local(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // A mixed pair of slashes can also begin a UNC path on Windows.
        if !matches!(
            path.components().next(),
            Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_))
        ) {
            return false;
        }
        path.to_str()
            .and_then(|s| s.get(3..))
            .is_some_and(|s| s.split_terminator(['\\', '/']).all(component))
    }
    #[cfg(not(windows))]
    {
        !path.to_string_lossy().starts_with("//")
            && !path
                .iter()
                .any(|x| x == ".." || x.eq_ignore_ascii_case("_npx"))
    }
}

pub(super) const CURSOR_VERSIONS: &str = "${LOCALAPPDATA}/cursor-agent/versions";

// Infer only known installer layouts from a selected version or dispatcher.
// A remote selection has no implicit USERPROFILE or LOCALAPPDATA.
pub(super) fn selected_location(file: &Path, template: &str) -> PathBuf {
    let (anchor, suffix) = match template {
        "~/.qoder" => (".qoder", ""),
        "~/.qoder-cn" => (".qoder-cn", ""),
        "~/.kimi-code/bin" => (".kimi-code", "bin"),
        "~/.kimi-code/versions" => (".kimi-code", "versions"),
        CURSOR_VERSIONS => ("cursor-agent", "versions"),
        "${USERPROFILE}/.local/share/claude/versions" => (".local", "share/claude/versions"),
        _ => return PathBuf::new(),
    };
    file.ancestors()
        .skip(1)
        .take(5)
        .find(|p| same(p, anchor))
        .map(|p| {
            if suffix.is_empty() {
                p.to_owned()
            } else {
                p.join(suffix)
            }
        })
        .unwrap_or_default()
}

// Validate the spelling before Path::components can hide "." or repeated
// separators. Neither a picked entry nor its package root can be a bare share.
fn share(path: &str) -> Option<&str> {
    let rest = path.strip_prefix(r"\\")?;
    let (server, rest) = rest.split_once('\\')?;
    let (name, tail) = rest.split_once('\\')?;
    if !component(server)
        || server.contains(['/', '@'])
        || server.chars().any(char::is_whitespace)
        || !component(name)
        || name.contains('/')
        || ["pipe", "mailslot", "ipc$"]
            .iter()
            .any(|s| name.eq_ignore_ascii_case(s))
        || !tail.split(['\\', '/']).all(component)
    {
        return None;
    }
    Some(&path[..2 + server.len() + 1 + name.len()])
}

// Only filesystem results may use the extended namespace. Never reinterpret
// a device or a volume GUID as an ordinary drive or network path.
#[cfg(any(windows, test))]
pub(super) fn from_os(path: &Path) -> Option<PathBuf> {
    let raw = path.to_str()?;
    if let Some(drive) = raw.strip_prefix(r"\\?\") {
        if drive
            .get(..4)
            .is_some_and(|s| s.eq_ignore_ascii_case(r"UNC\"))
        {
            let normal = format!(r"\\{}", &drive[4..]);
            share(&normal)?;
            return Some(normal.into());
        }
        if !drive.as_bytes().first()?.is_ascii_alphabetic() || !drive[1..].starts_with(r":\") {
            return None;
        }
        return Some(drive.into());
    }
    Some(path.to_owned())
}

impl<'a> Scope<'a> {
    pub(super) fn selected(path: &'a Path) -> Option<Self> {
        let raw = path.to_str()?;
        if !super::valid_path_length(raw) {
            return None;
        }
        if raw.starts_with(r"\\") {
            return share(raw).map(Self::Share);
        }
        local(path).then_some(Self::Local)
    }

    pub(super) fn allows(self, path: &Path) -> bool {
        match self {
            // This also guards reparse targets before check_links follows them.
            Self::Automatic(batch) => local(path) && (batch.local_drive)(path),
            Self::Local => local(path),
            Self::Share(root) => path
                .to_str()
                .and_then(share)
                .is_some_and(|s| s.eq_ignore_ascii_case(root)),
        }
    }

    pub(super) fn installation_id(
        self,
        platform: &impl DesktopPlatform,
        agent: &str,
        volume: u64,
        file: &str,
    ) -> Option<String> {
        let mut id = agent.to_owned();
        if let Self::Share(root) = self {
            // Volume serials and file IDs are not globally unique across
            // servers. Do not expose the server or share name in a host ID.
            if file.bytes().all(|b| b == b'0') {
                return None;
            }
            let digest = platform.sha256(root.to_ascii_lowercase().as_bytes()).ok()?;
            id.push_str("-unc-");
            id.push_str(digest.get(..32)?);
        }
        Some(format!("{id}-{volume:016x}-{file}"))
    }

    #[cfg(windows)]
    fn link_target(self, link: &Path, raw: &Path) -> Option<PathBuf> {
        use std::path::Component;
        let target = from_os(raw)?;
        let target = if target.is_absolute() {
            target
        } else if target.has_root()
            || target
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
        {
            return None;
        } else {
            link.parent()?.join(target)
        };
        self.allows(&target).then_some(target)
    }

    // Check each reparse point *before* following it. Canonicalizing a local
    // link first could already open an unselected remote share.
    #[cfg(windows)]
    fn check_links(self, path: &Path, remaining: &mut usize) -> Option<()> {
        let parts: Vec<_> = path
            .ancestors()
            .take_while(|p| p.file_name().is_some())
            .collect();
        if let Self::Automatic(batch) = self
            && !batch.may_exist(&parts)
        {
            return None;
        }
        for part in parts.into_iter().rev() {
            if !reparse(&fs::symlink_metadata(part).ok()?) {
                continue;
            }
            *remaining = remaining.checked_sub(1)?;
            let target = self.link_target(part, &fs::read_link(part).ok()?)?;
            self.check_links(&target, remaining)?;
        }
        Some(())
    }

    pub(super) fn real(self, path: &Path) -> Option<PathBuf> {
        if !path.is_absolute() || !self.allows(path) {
            return None;
        }
        #[cfg(windows)]
        self.check_links(path, &mut 16)?;
        let full = fs::canonicalize(path).ok()?;
        #[cfg(windows)]
        let full = from_os(&full)?;
        self.allows(&full).then_some(full)
    }

    pub(super) fn is_file(self, path: &Path) -> bool {
        self.real(path).is_some_and(|file| file.is_file())
    }

    // A broken or disallowed link is still a release pointer. Do not follow it
    // or silently fall back to a different installation.
    pub(super) fn missing_child(self, dir: &Path, name: &str) -> bool {
        self.real(dir).is_some_and(|parent| {
            fs::symlink_metadata(parent.join(name))
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        })
    }

    pub(super) fn children(self, dir: &Path) -> impl Iterator<Item = PathBuf> {
        self.real(dir)
            .and_then(|_| fs::read_dir(dir).ok())
            .into_iter()
            .flatten()
            .flatten()
            .take(1024)
            .map(|e| e.path())
    }

    pub(super) fn bounded_text(self, path: &Path, limit: u64) -> Option<String> {
        let path = self.real(path)?;
        let info = path.metadata().ok()?;
        if !info.is_file() || info.len() > limit {
            return None;
        }
        let mut content = String::new();
        fs::File::open(path)
            .ok()?
            .take(limit + 1)
            .read_to_string(&mut content)
            .ok()?;
        (content.len() <= limit as usize).then_some(content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(batch: &Batch<'_>, root: &Path, path: &Path) -> bool {
        let parts: Vec<_> = path.ancestors().take_while(|p| *p != root).collect();
        batch.may_exist(&parts)
    }

    #[test]
    fn missing_prefix_is_shared_only_inside_one_automatic_scan() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let prefix = root
            .join("工具".repeat(30))
            .join("b".repeat(110))
            .join("c".repeat(110));
        fs::create_dir_all(&prefix).unwrap();
        let modules = prefix.join("node_modules");
        let first = modules.join("first/package.json");
        let next = modules.join("second/package.json");
        let batch = Batch::new(&|_| true);
        assert!(!probe(&batch, root, &first));
        let count = batch.prefixes.borrow().len();
        assert!(!probe(&batch, root, &next));
        assert_eq!(batch.prefixes.borrow().len(), count);
        assert!(!batch.prefixes.borrow().contains_key(next.as_os_str()));
        fs::create_dir_all(next.parent().unwrap()).unwrap();
        fs::write(&next, "{}").unwrap();
        let fresh = Batch::new(&|_| true);
        assert!(probe(&fresh, root, &next));
        assert!(!fresh.prefixes.borrow().contains_key(next.as_os_str()));
        fs::remove_file(&next).unwrap();
        assert!(!probe(&fresh, root, &next));
    }

    #[cfg(unix)]
    #[test]
    fn probes_preserve_case_and_stop_at_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let batch = Batch::new(&|_| true);
        assert!(!probe(&batch, root, &root.join("tools/copilot.exe")));
        let dir = root.join("Tools");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("copilot.exe"), "fixture").unwrap();
        assert!(probe(&batch, root, &dir.join("copilot.exe")));

        let link = root.join("alias");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        // A link must go through the normal scoped walk, even for a missing child.
        assert!(probe(&batch, root, &link.join("missing.exe")));
        assert!(!batch.prefixes.borrow().contains_key(link.as_os_str()));
    }

    #[test]
    fn only_explicit_ordinary_unc_paths_grant_a_single_share() {
        for raw in [
            r"\\server\tools\AI 助手\kimi.exe",
            r"\\host.example.com\tools$\node_modules\@moonshot-ai\kimi-code\dist\main.mjs",
            r"\\wsl.localhost\Ubuntu\home\dev\cline.exe",
            r"\\wsl$\Ubuntu-24.04\home\dev\opencode.exe",
        ] {
            let file = Path::new(raw);
            assert!(!Scope::Local.allows(file));
            let scope = Scope::selected(file).unwrap();
            assert!(scope.allows(file));
            let extended = PathBuf::from(format!(r"\\?\UNC\{}", &raw[2..]));
            assert!(Scope::selected(&extended).is_none());
            assert_eq!(from_os(&extended).as_deref(), Some(file));
            assert!(!scope.allows(Path::new(r"C:\tools\kimi.exe")));
            assert!(!scope.allows(Path::new(r"\\alternate\tools\kimi.exe")));
            assert!(!scope.allows(Path::new(r"\\server\tools-backup\kimi.exe")));
        }
        let scope = Scope::selected(Path::new(r"\\files\tools\kimi.cmd")).unwrap();
        // A file at the share's top level is a valid selection. A bare
        // package root would fail the launch contract even for that file.
        assert!(!scope.allows(Path::new(r"\\files\tools")));
        assert!(!scope.allows(Path::new(r"\\files\tools\")));
        assert!(from_os(Path::new(r"\\?\UNC\files\tools\")).is_none());
        assert!(scope.allows(Path::new(r"\\FILES\TOOLS\node_modules\pkg\dist/main.mjs")));
        assert!(!scope.allows(Path::new(r"\\files\toolset\kimi.exe")));
        assert!(!scope.allows(Path::new(r"\\files\tools\..\other\kimi.exe")));
        assert_eq!(
            from_os(Path::new(r"\\?\C:\tools\kimi.exe")).unwrap(),
            Path::new(r"C:\tools\kimi.exe")
        );
        assert!(from_os(Path::new(r"\\?\GLOBALROOT\Device\HarddiskVolume1\cli.exe")).is_none());
        assert!(from_os(Path::new(r"\\?\UNC\server\pipe\cli.exe")).is_none());
    }

    #[test]
    fn malformed_or_special_unc_names_are_refused_before_filesystem_access() {
        for raw in [
            r"\\server",
            r"\\server\",
            r"\\server\share",
            r"\\server\share\",
            r"\\server\\copilot.exe",
            r"\\\server\share\copilot.exe",
            r"\\server\share\\copilot.exe",
            r"\\server\share\dir\\copilot.exe",
            r"\\server\share\.\copilot.exe",
            r"\\server\share\dir\..\copilot.exe",
            r"\\server\share\dir/../copilot.exe",
            r"\\server\share\dir.\copilot.exe",
            r"\\server \share\copilot.exe",
            r"\\bad host\share\copilot.exe",
            r"\\server@SSL\share\copilot.exe",
            r"\\server\share \copilot.exe",
            r"\\server\share\copilot.exe:alternate",
            r"\\server\share:stream\copilot.exe",
            r"\\server\share\aux.txt\copilot.exe",
            r"\\server\share\COM1 .txt\copilot.exe",
            r"\\server\share\LPT²\copilot.exe",
            r"\\server\share\_NpX\copilot.exe",
            r"\\server\share\a?b\copilot.exe",
            "\\\\server\\share\\bad\nname\\copilot.exe",
            r"\\.\pipe\copilot.exe",
            r"\\server\PiPe\copilot.exe",
            r"\\server\MAILSLOT\copilot.exe",
            r"\\server\ipc$\copilot.exe",
            r"\\?\C:\copilot.exe",
            r"\\?\UNC\server\share\copilot.exe",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\copilot.exe",
            r"//server/share/copilot.exe",
            r"\/server\share\copilot.exe",
        ] {
            let path = Path::new(raw);
            assert!(Scope::selected(path).is_none(), "{raw}");
            assert!(!Scope::Local.allows(path), "{raw}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn mapped_drive_is_manual_only_even_when_reached_through_a_link() {
        let link = Path::new(r"C:\links\copilot.exe");
        let mapped = Path::new(r"Z:\apps\copilot.exe");
        let local_drive = |path: &Path| {
            assert!(local(path));
            path.starts_with(r"C:\")
        };
        let batch = Batch::new(&local_drive);
        let automatic = Scope::Automatic(&batch);
        assert!(automatic.allows(link));
        assert!(!automatic.allows(mapped));
        assert!(!automatic.allows(Path::new("z:/apps/copilot.exe")));
        assert!(!automatic.allows(Path::new(r"\\wsl$\Ubuntu\apps\copilot.exe")));
        assert!(automatic.link_target(link, mapped).is_none());
        assert!(
            automatic
                .link_target(link, Path::new(r"\\?\Z:\apps"))
                .is_none()
        );
        assert!(automatic.link_target(link, Path::new(r"C:\apps")).is_some());
        assert!(Scope::selected(mapped).unwrap().allows(mapped));
    }

    #[cfg(windows)]
    #[test]
    fn reparse_targets_cannot_switch_the_selected_namespace() {
        let local = Path::new(r"C:\links\copilot.exe");
        let remote = Path::new(r"\\server\share\bin\copilot.exe");
        let extended = Path::new(r"\\?\UNC\server\share\bin\copilot.exe");
        let scope = Scope::selected(remote).unwrap();
        assert!(Scope::Local.link_target(local, remote).is_none());
        assert!(Scope::Local.link_target(local, extended).is_none());
        assert_eq!(scope.link_target(remote, extended).as_deref(), Some(remote));
        assert_eq!(
            scope
                .link_target(remote, Path::new(r"v1\copilot.exe"))
                .unwrap(),
            Path::new(r"\\server\share\bin\v1\copilot.exe")
        );
        for target in [
            local,
            Path::new(r"\\server\other\copilot.exe"),
            Path::new(r"\\?\UNC\other\share\copilot.exe"),
            Path::new(r"\\?\UNC\server\pipe\copilot.exe"),
            Path::new(r"\other\copilot.exe"),
            Path::new(r"..\other\copilot.exe"),
            Path::new(r"C:copilot.exe"),
        ] {
            assert!(scope.link_target(remote, target).is_none(), "{target:?}");
        }
    }
}
