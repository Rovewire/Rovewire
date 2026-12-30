//! Windows discovery is deliberately separate from qualification. Even a valid PE
//! header identifies an architecture and subsystem, not a trusted publisher.
use super::{Scanner, Scope, packages, same, winget_entries};
use crate::platform::DesktopPlatform;
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

pub(super) fn same_path(a: &Path, b: &Path) -> bool {
    a.components().count() == b.components().count()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| x.eq_ignore_ascii_case(y))
}

impl Scope<'_> {
    // WSL and SMB servers can have case-sensitive directories. A differently
    // cased selection must refer to the same file as the pinned package path.
    pub(super) fn matches_file(self, picked: &Path, pinned: &Path) -> bool {
        same_path(picked, pinned)
            && (picked == pinned
                || matches!(self, Self::Automatic(_) | Self::Local)
                || self
                    .real(picked)
                    .is_some_and(|p| self.real(pinned) == Some(p)))
    }

    // A profile can be reached through a junction or a Windows short path.
    // Compare its resolved directory with the pinned parent, never resolve a
    // different executable just to make the names match.
    fn matches_install_dir(self, dir: &Path, pinned: &Path) -> bool {
        self.matches_file(dir, pinned)
            || self
                .real(dir)
                .is_some_and(|real| self.matches_file(&real, pinned))
    }

    /// A junction may own the whole package, but not redirect its individual
    /// entries. The package and its contents must stay in the selected scope.
    fn owned_target(self, root: &Path, path: &Path) -> Option<PathBuf> {
        if !self.allows(root) {
            return None;
        }
        let relative = path.strip_prefix(root).ok()?;
        let actual = self.real(path)?;
        let expected = self.real(root)?.join(relative);
        let owned = match self {
            Self::Automatic(_) | Self::Local => same_path(&actual, &expected),
            Self::Share(_) => actual == expected,
        };
        owned.then_some(actual)
    }

    pub(super) fn owned_file(self, root: &Path, relative: &str) -> Option<PathBuf> {
        let file = root.join(relative);
        let actual = self.owned_target(root, &file)?;
        let info = actual.metadata().ok()?;
        (info.is_file() && info.len() > 0).then(|| file.components().collect())
    }

    pub(super) fn console(self, path: &Path) -> bool {
        pe_subsystem(self, path) == Some(3)
    }
}

fn pe_subsystem(scope: Scope<'_>, path: &Path) -> Option<u16> {
    let path = scope.real(path)?;
    if !path.is_file() {
        return None;
    }
    let mut f = fs::File::open(path).ok()?;
    let mut dos = [0; 64];
    f.read_exact(&mut dos).ok()?;
    if &dos[..2] != b"MZ" {
        return None;
    }
    let offset = u32::from_le_bytes(dos[60..64].try_into().ok()?);
    if !(64..=1024 * 1024).contains(&offset) {
        return None;
    }
    f.seek(SeekFrom::Start(offset.into())).ok()?;
    // Signature + COFF header + the PE32+ optional header through Subsystem.
    let mut pe = [0; 94];
    f.read_exact(&mut pe).ok()?;
    let word = |i: usize| u16::from_le_bytes([pe[i], pe[i + 1]]);
    if &pe[..4] != b"PE\0\0"
        || word(4) != crate::WINDOWS_MACHINE
        || word(20) < 70
        || word(22) & 0x2002 != 0x0002
        || word(24) != 0x20b
    {
        return None;
    }
    Some(word(92))
}

// The retired Python kimi-cli and Kimi Code both publish kimi.exe. Use the
// upstream Windows installer's bounded distlib launcher marker, without
// renaming, migrating or executing the legacy file.
fn legacy_kimi(path: &Path) -> std::io::Result<bool> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(256 * 1024)
        .read_to_end(&mut bytes)?;
    Ok(bytes.windows(b"kimi_cli".len()).any(|s| s == b"kimi_cli"))
}

fn shim_directory(path: &Path) -> bool {
    path.ancestors().skip(1).any(|dir| {
        same(dir, "shims")
            || same(dir, "WindowsApps")
            || (same(dir, "bin")
                && dir.parent().is_some_and(|p| {
                    same(p, "Volta") || same(p, ".volta") || same(p, "chocolatey")
                }))
    })
}

// A Python console launcher alone does not identify the Hermes project.
// The installer publishes both <home>/bin and <checkout>/.hermes/bin.
// Older checkouts can also have a direct venv/Scripts launcher.
fn hermes_project(scope: Scope<'_>, entry: &Path) -> Option<()> {
    let bin = entry.parent()?;
    if !same(bin, "bin") && !same(bin, "Scripts") {
        return None;
    }
    let parent = bin.parent()?;
    let repo = if same(parent, "venv") {
        parent.parent()?.to_owned()
    } else if same(parent, "hermes-agent") {
        parent.to_owned()
    } else if same(bin, "bin") && same(parent, ".hermes") {
        let child = parent.join("hermes-agent");
        let checkout = parent.parent()?;
        // A home named .hermes and a checkout's own .hermes look alike.
        // A second checkout must not supply metadata for this launcher.
        if scope.missing_child(parent, "hermes-agent") {
            checkout.to_owned()
        } else if scope.owned_file(checkout, "hermes_cli/main.py").is_some() {
            return None;
        } else {
            child
        }
    } else {
        parent.join("hermes-agent")
    };
    scope.owned_file(&repo, "hermes_cli/main.py")?;
    let text = scope.bounded_text(&scope.owned_file(&repo, "pyproject.toml")?, 256 * 1024)?;
    let mut section = "";
    let (mut project, mut command, mut version) = (false, false, false);
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line;
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let raw = value.trim_start();
        let Some(quote @ ('"' | '\'')) = raw.chars().next() else {
            continue;
        };
        let Some((value, _)) = raw[1..].split_once(quote) else {
            continue;
        };
        match (section, key.trim()) {
            ("[project]", "name") => project = value == "hermes-agent",
            ("[project]", "version") => version = packages::version(value),
            ("[project.scripts]", "hermes") => command = value == "hermes_cli.main:main",
            _ => {}
        }
    }
    (project && command && version).then_some(())
}

fn version_dir(dir: &Path, cursor: bool) -> bool {
    let Some(name) = dir.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if !cursor {
        return packages::version(name.strip_prefix('v').unwrap_or(name));
    }
    let Some((date, commit)) = name.split_once('-') else {
        return false;
    };
    date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'.',
            _ => b.is_ascii_digit(),
        })
        && (6..=40).contains(&commit.len())
        && commit.bytes().all(|b| b.is_ascii_hexdigit())
}

fn zcode_bundle(scope: Scope<'_>, root: &Path) -> bool {
    let Some(meta) = scope.session_json(root, "resources/glm/.node-bundle-meta.json") else {
        return false;
    };
    meta["entry"] == "zcode.cjs"
        && meta["runtime"] == "electron-node"
        && meta["platform"] == format!("win32-{}", crate::WINDOWS_ARCH)
        && meta["source"] == "apps/zcode-cli/packages/cli/dist/zcode.cjs"
}

fn in_modules(path: &Path) -> bool {
    path.iter().any(|x| x.eq_ignore_ascii_case("node_modules"))
}

fn release_number(file: &Path, command: &str) -> Option<[u32; 3]> {
    let version = file
        .file_name()?
        .to_str()?
        .strip_prefix(command)?
        .strip_prefix('-')?
        .strip_suffix(".exe")?;
    let mut parts = version.split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        let part = parts.next()?;
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *number = part.parse().ok()?;
    }
    parts.next().is_none().then_some(numbers)
}

// The Windows updater activates a release using a same-directory symlink,
// or a file copy when symlinks are unavailable. Bind the stable entry so a
// later update or rollback changes its file identity on revalidation.
fn qoder_entry<'a>(scope: Scope<'_>, picked: &'a Path, actual: &'a Path) -> Option<&'a Path> {
    let dir = picked.parent()?;
    let name = picked.file_name()?.to_str()?;
    let home = dir
        .parent()
        .filter(|bin| same(bin, "bin"))
        .and_then(Path::parent);
    let command = match home {
        Some(home) if same(home, ".qoder") => "qodercli",
        Some(home) if same(home, ".qoder-cn") => "qoderclicn",
        _ => return same(actual, name).then_some(actual),
    };
    if !same(dir, command) || !scope.matches_install_dir(dir, actual.parent()?) {
        return None;
    }
    let stable = same(picked, &format!("{command}.exe"));
    let numbered = release_number(actual, command).is_some();
    if stable && (same(actual, name) || numbered) {
        return Some(picked);
    }
    // Picking a numbered file explicitly pins that version, not an alias.
    (numbered && same(actual, name)).then_some(actual)
}

impl<P: DesktopPlatform> Scanner<'_, P> {
    pub(super) fn session_rule(&mut self, rule: &Value, dirs: &[PathBuf]) {
        for s in rule["platforms"][0]["sources"].as_array().unwrap() {
            match s["type"].as_str().unwrap() {
                "npm" | "managed_package" => self.session_package(rule, s, dirs),
                "desktop" => self.desktop(rule, s, dirs),
                "known_path" => {
                    let path = (self.location)(s["path"].as_str().unwrap());
                    if s["version_depth"] == 1 {
                        self.versions(rule, s, &path);
                    } else if self.manual.is_none_or(|file| same_path(file, &path)) {
                        self.native(rule, s, &path);
                    }
                }
                "path" => {
                    if rule["agent_id"] == "qoder" {
                        self.qoder_installer(rule, s);
                    }
                    for name in s["names"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(Value::as_str)
                    {
                        if !name.ends_with(".exe") {
                            continue;
                        }
                        if let Some(file) = self.manual {
                            if same(file, name) {
                                self.native(rule, &json!({"type":"manual"}), file);
                            }
                        } else {
                            for dir in dirs {
                                self.native(rule, s, &dir.join(name));
                            }
                        }
                    }
                }
                "winget" if self.manual.is_none() => {
                    let base = (self.location)("${LOCALAPPDATA}/Microsoft/WinGet/Packages");
                    winget_entries(self.scope, &base, s, |entry| self.native(rule, s, entry));
                }
                _ => {}
            }
        }
    }

    fn native(&mut self, rule: &Value, source: &Value, path: &Path) {
        // A platform npm package must never bypass its metadata checks via
        // PATH or the manual picker. Resolve WinGet links to their actual PE.
        if in_modules(path) {
            return;
        }
        let Some(entry) = self.scope.real(path) else {
            return;
        };
        let selected = if rule["agent_id"] == "qoder" {
            let Some(selected) = qoder_entry(self.scope, path, &entry) else {
                return;
            };
            selected
        } else {
            if !path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| same(&entry, name))
            {
                return;
            }
            entry.as_path()
        };
        if in_modules(&entry)
            || shim_directory(&entry)
            || !self.scope.console(&entry)
            || (rule["agent_id"] == "kimi-code" && legacy_kimi(&entry).unwrap_or(true))
            || (rule["agent_id"] == "hermes" && hermes_project(self.scope, &entry).is_none())
        {
            return;
        }
        self.record(rule, source, selected, None);
    }

    // Qoder and Qoder CN install separate dispatchers. The native targets
    // live under the edition's bin directory, including versioned copies.
    fn qoder_installer(&mut self, rule: &Value, source: &Value) {
        for (home, command, alias) in [
            ("~/.qoder", "qodercli", "qoder"),
            ("~/.qoder-cn", "qoderclicn", "qodercn"),
        ] {
            let root = match self.manual {
                Some(file) => super::paths::selected_location(file, home),
                None => (self.location)(home),
            };
            if !self.scope.allows(&root) {
                continue;
            }
            let bin = root.join("bin");
            let versions = bin.join(command);
            if let Some(file) = self.manual {
                if file.parent().is_some_and(|p| same_path(p, &versions))
                    && release_number(file, command).is_some()
                {
                    self.native(rule, source, file);
                    continue;
                }
                if !file
                    .parent()
                    .is_some_and(|p| same_path(p, &root.join("entry")))
                    || !(same(file, &format!("{alias}.cmd")) || same(file, &format!("{alias}.ps1")))
                {
                    continue;
                }
            }
            let name = format!("{command}.exe");
            if self.scope.missing_child(&bin, command) {
                self.native(rule, source, &bin.join(name));
            } else {
                // Retained downloads may be newer than the active rollback.
                // A missing or broken activation never selects a backup.
                self.native(rule, source, &versions.join(name));
            }
        }
    }

    fn desktop(&mut self, rule: &Value, source: &Value, dirs: &[PathBuf]) {
        let name = source["name"].as_str().unwrap();
        let relative = source["entry"].as_str().unwrap();
        let mut roots = Vec::new();
        if let Some(file) = self.manual {
            if same(file, name) && self.scope.matches_file(file, &file.with_file_name(name)) {
                roots.extend(file.parent().map(Path::to_owned));
            } else if let Some(root) = file
                .ancestors()
                .nth(Path::new(relative).components().count())
                && self.scope.matches_file(file, &root.join(relative))
            {
                roots.push(root.to_owned());
            }
        } else {
            let query = json!({"type":"app_paths", "name":name});
            for exe in self.platform.system_paths(&query) {
                let exe = exe
                    .to_str()
                    .and_then(|s| s.strip_prefix('"')?.strip_suffix('"'))
                    .map(Path::new)
                    .unwrap_or(exe.as_path());
                if same(exe, name) {
                    roots.extend(exe.parent().map(Path::to_owned));
                }
            }
            roots.extend(super::shortcut::install_roots(
                self.scope,
                name,
                self.location,
            ));
            roots.extend(
                source["roots"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .map(self.location),
            );
            for dir in dirs {
                roots.push(dir.clone());
                if same(dir, "bin") {
                    roots.extend(dir.parent().map(Path::to_owned));
                }
            }
        }
        roots.sort();
        roots.dedup();
        for root in roots {
            let Some(entry) = self.scope.owned_file(&root, relative) else {
                continue;
            };
            // The GUI is only an installation anchor. Never pass it to a connector.
            if self
                .scope
                .owned_file(&root, name)
                .and_then(|app| pe_subsystem(self.scope, &app))
                != Some(2)
            {
                continue;
            }
            if relative.ends_with(".exe") {
                if self.scope.console(&entry) {
                    self.record(rule, source, &entry, None);
                }
            } else if rule["agent_id"] == "zcode" && zcode_bundle(self.scope, &root) {
                self.record(rule, source, &entry, Some((&root, None)));
            }
        }
    }

    fn versions(&mut self, rule: &Value, source: &Value, base: &Path) {
        if !self.scope.allows(base) {
            return;
        }
        let relative = source["entry"].as_str().unwrap();
        let cursor = rule["agent_id"] == "cursor";
        let mut versions = Vec::new();
        if let Some(file) = self.manual {
            if relative == "kimi.exe"
                && file
                    .parent()
                    .is_some_and(|p| self.scope.matches_install_dir(base, p))
                && release_number(file, "kimi").is_some()
            {
                self.native(rule, source, file);
                return;
            }
            if let Some(dir) = file.parent()
                && self.scope.matches_file(file, &dir.join(relative))
                && dir
                    .parent()
                    .is_some_and(|p| self.scope.matches_install_dir(base, p))
            {
                versions.push(dir.to_owned());
            } else {
                let dispatcher = cursor
                    && file
                        .parent()
                        .zip(base.parent())
                        .is_some_and(|(a, b)| same_path(a, b))
                    && [
                        "cursor-agent.cmd",
                        "cursor-agent.ps1",
                        "agent.cmd",
                        "agent.ps1",
                    ]
                    .iter()
                    .any(|name| same(file, name));
                if !dispatcher {
                    return;
                }
            }
        }
        if versions.is_empty() {
            if cursor
                && base
                    .parent()
                    .is_none_or(|p| self.scope.owned_target(p, base).is_none())
            {
                return;
            }
            versions.extend(self.scope.children(base));
        }
        for dir in versions {
            if relative == "kimi.exe" && release_number(&dir, "kimi").is_some() {
                self.native(rule, source, &dir);
                continue;
            }
            if !version_dir(&dir, cursor) {
                continue;
            }
            // A relocated cursor-agent may itself be a junction. Its versions
            // directory and each release must still belong to that installation.
            if cursor
                && base
                    .parent()
                    .is_none_or(|p| self.scope.owned_target(p, &dir).is_none())
            {
                continue;
            }
            let Some(entry) = self.scope.owned_file(&dir, relative) else {
                continue;
            };
            if relative.ends_with(".exe") {
                self.native(rule, source, &entry);
            } else if self
                .scope
                .owned_file(&dir, "node.exe")
                .is_some_and(|p| self.scope.console(&p))
            {
                // The Cursor installer promotes complete version directories
                // and replaces the .cmd/.ps1 launchers independently.
                self.record(rule, source, &entry, Some((&dir, None)));
            }
        }
    }
}
