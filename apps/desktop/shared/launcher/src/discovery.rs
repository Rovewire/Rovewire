//! Pinned Windows metadata. Automatic discovery is local. An explicitly
//! picked or remembered entry may also be on a Windows share.
use crate::platform::DesktopPlatform;
use paths::{Scope, local};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    path::{Path, PathBuf},
};

mod packages;
mod paths;
mod shortcut;
#[cfg(test)]
mod tests;
mod windows;

// Shell paths are UTF-16. A byte cap would exclude non-ASCII installations.
fn valid_path_length(value: &str) -> bool {
    value.encode_utf16().take(32_761).count() <= 32_760
}

const SESSION_RULES: [&str; 10] = [
    include_str!("../rules/zcode.json"),
    include_str!("../rules/kimi-code.json"),
    include_str!("../rules/opencode.json"),
    include_str!("../rules/copilot.json"),
    include_str!("../rules/hermes.json"),
    include_str!("../rules/minimax-code.json"),
    include_str!("../rules/cline.json"),
    include_str!("../rules/kilo.json"),
    include_str!("../rules/qoder.json"),
    include_str!("../rules/cursor.json"),
];

fn winget_entries(scope: Scope<'_>, base: &Path, source: &Value, mut visit: impl FnMut(&Path)) {
    let prefix = format!("{}_", source["package_id"].as_str().unwrap());
    let entry = expand(source["entry"].as_str().unwrap());
    for package in scope.children(base).filter(|dir| {
        dir.file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with(&prefix))
    }) {
        visit(&package.join(&entry));
        for sub in scope.children(&package) {
            visit(&sub.join(&entry));
        }
    }
}

impl Scope<'_> {
    fn legacy_file(self, root: &Path, relative: &str) -> Option<PathBuf> {
        match self {
            // These paths may already be saved with mixed separators. The
            // service compares their exact spelling when revalidating.
            Self::Automatic(_) | Self::Local => Some(root.join(relative)),
            Self::Share(_) => self.owned_file(root, relative),
        }
    }

    fn session_json(self, root: &Path, relative: &str) -> Option<Value> {
        let path = self.owned_file(root, relative)?;
        let text = self.bounded_text(&path, 256 * 1024)?;
        serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
    }
}
fn same(path: &Path, name: &str) -> bool {
    path.file_name()
        .is_some_and(|x| x.eq_ignore_ascii_case(name))
}

// A DSH release may change its declared Node range. Only the pinned rule
// can override the default, and only for the exact installed version.
fn matches_dsh_engine(meta: &Value, engines: &Value) -> bool {
    let expected = meta["version"]
        .as_str()
        .and_then(|version| engines["node_by_version"].get(version))
        .unwrap_or(&engines["node"]);
    expected
        .as_str()
        .is_some_and(|range| !range.is_empty() && meta["engines"]["node"].as_str() == Some(range))
}

fn expand(s: &str) -> PathBuf {
    let mut s = s
        .replace('~', "${USERPROFILE}")
        .replace("${target}", "x86_64-pc-windows-msvc");
    for k in [
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "ProgramFiles",
        "ProgramData",
        "KIMI_INSTALL_DIR",
        "HERMES_HOME",
        "MCODE_INSTALL_DIR",
        "NPM_CONFIG_PREFIX",
        "BUN_INSTALL",
    ] {
        let token = format!("${{{k}}}");
        if s.contains(&token) {
            let Ok(v) = env::var(k) else {
                return PathBuf::new();
            };
            if !local(Path::new(&v)) {
                return PathBuf::new();
            }
            s = s.replace(&token, &v);
        }
    }
    PathBuf::from(s)
}
struct Scanner<'a, P> {
    platform: &'a P,
    scope: Scope<'a>,
    location: &'a dyn Fn(&str) -> PathBuf,
    found: BTreeMap<String, Value>,
    manual: Option<&'a Path>,
}
impl<P: DesktopPlatform> Scanner<'_, P> {
    fn record(
        &mut self,
        rule: &Value,
        source: &Value,
        entry: &Path,
        package: Option<(&Path, Option<&str>)>,
    ) {
        let id = rule["agent_id"].as_str().unwrap();
        let origin = source["type"].as_str().unwrap();
        if !entry.to_str().is_some_and(valid_path_length)
            || self.found.len() >= 256
            || !self.scope.is_file(entry)
            || package.is_some_and(|(root, _)| !self.scope.allows(root))
        {
            return;
        }
        let Ok(identity) = self.platform.file_identity(entry) else {
            return;
        };
        let file = identity
            .file
            .iter()
            .map(|x| format!("{x:02x}"))
            .collect::<String>();
        let Some(key) = self
            .scope
            .installation_id(self.platform, id, identity.volume, &file)
        else {
            return;
        };
        let row = self.found.entry(key.clone()).or_insert_with(|| {
            let kind = match origin {
                "appx" | "managed_package" => origin,
                "desktop" | "known_path" if package.is_some() => "managed_package",
                _ if package.is_some() => "npm",
                _ => "native",
            };
            let version = package.and_then(|(_, v)| v).filter(|v| v.len() < 80);
            // An npm scope joins as "@scope/name", while a later picker
            // scan starts from the OS path. Persist one spelling for both.
            let entry = entry.components().collect::<PathBuf>();
            let package_root = package.map(|(root, _)| root.components().collect::<PathBuf>());
            json!({
                "installation_id": key, "agent_id": id, "label": rule["display_name"],
                "platform":"windows", "runtime_env":"native", "arch":"x64", "kind":kind,
                "entry_path":entry, "display_path":entry, "package_root":package_root,
                "version":version, "version_source":if version.is_some(){"package.json"}else{"unknown"},
                "file_identity":{"volume":format!("{:016x}",identity.volume),"file":file},
                "sources":[], "manual":self.manual.is_some(), "ignored":false, "ignored_at":null,
                "presence":"present", "qualification":"unverified"
            })
        });
        let sources = row["sources"].as_array_mut().unwrap();
        if !sources.contains(&json!(origin)) {
            sources.push(json!(origin))
        }
    }
    fn package(&mut self, rule: &Value, s: &Value, dir: &Path) {
        let Some(meta) = self
            .scope
            .legacy_file(dir, "package.json")
            .and_then(|path| self.scope.bounded_text(&path, 1024 * 1024))
            .and_then(|v| serde_json::from_str::<Value>(&v).ok())
        else {
            return;
        };
        if meta["name"] != s["package"] {
            return;
        }
        let identity = &rule["platforms"][0]["identity"];
        let mut entries = vec![];
        if let Some(bin) = identity["bin"]["dsh"].as_str() {
            if meta["bin"]["dsh"]
                .as_str()
                .map(|b| b.trim_start_matches("./"))
                != Some(bin)
                || !matches_dsh_engine(&meta, &identity["engines"])
            {
                return;
            }
            entries.extend(self.scope.legacy_file(dir, bin));
        } else if let Some(key) = identity["bin_key"].as_str() {
            if meta["bin"][key].as_str().is_none() {
                return;
            }
            entries.extend(self.scope.legacy_file(dir, "dist/index.js"));
        } else if let Some(pkg) = s["platform_package"].as_str() {
            let Some(modules) = dir.parent().and_then(Path::parent) else {
                return;
            };
            for root in [
                dir.join("node_modules").join(pkg),
                modules.join(pkg),
                dir.into(),
            ] {
                for e in s["entries"].as_array().unwrap() {
                    let entry = expand(e.as_str().unwrap());
                    entries.extend(self.scope.legacy_file(&root, entry.to_str().unwrap()));
                }
            }
        } else {
            entries.extend(self.scope.legacy_file(dir, "claude.exe"));
        }
        for p in entries {
            self.record(rule, s, &p, Some((dir, meta["version"].as_str())))
        }
    }
    // The legacy rules also accept npm shims. On a remote share only inspect
    // the exact manifest, the owner of a picked script, or the shim's prefix.
    // Searching an ancestor could select an unrelated user's installation.
    fn selected_remote_package(&mut self, rule: &Value, source: &Value, file: &Path) {
        let Some(parent) = file.parent() else {
            return;
        };
        let platform = &rule["platforms"][0];
        let identity = &platform["identity"];
        if same(file, "package.json") {
            if self.scope.matches_file(file, &parent.join("package.json")) {
                self.package(rule, source, parent);
            }
            return;
        }
        let script = identity["bin"]["dsh"]
            .as_str()
            .or_else(|| identity["bin_key"].is_string().then_some("dist/index.js"));
        if let (Some(script), Some(root)) = (script, parent.parent())
            && self.scope.matches_file(file, &root.join(script))
        {
            self.package(rule, source, root);
            return;
        }
        if identity["executable"]
            .as_str()
            .is_some_and(|exe| same(file, exe))
        {
            // Direct executables are handled by the native rule.
            return;
        }
        if platform["sources"].as_array().unwrap().iter().any(|s| {
            s["names"]
                .as_array()
                .is_some_and(|names| names.iter().any(|name| same(file, name.as_str().unwrap())))
        }) {
            let root = packages::modules_root(parent).join(source["package"].as_str().unwrap());
            self.package(rule, source, &root);
        }
    }

    fn rule(&mut self, rule: Value, dirs: &[PathBuf]) {
        let p = &rule["platforms"][0];
        let exe = p["identity"]["executable"].as_str().unwrap_or("");
        for s in p["sources"].as_array().unwrap() {
            let origin = s["type"].as_str().unwrap();
            if let Some(file) = self.manual {
                let winget = origin == "winget"
                    && same(file, expand(s["entry"].as_str().unwrap()).to_str().unwrap());
                let version_path = origin == "known_path"
                    && s["version_depth"] == 1
                    && file.parent() == Some(&(self.location)(s["path"].as_str().unwrap()))
                    && file.file_name().is_some_and(|n| {
                        n.to_string_lossy()
                            .starts_with(|c: char| c.is_ascii_digit())
                    });
                if winget || version_path {
                    self.record(&rule, s, file, None);
                } else if origin == "npm" {
                    if matches!(self.scope, Scope::Share(_)) {
                        self.selected_remote_package(&rule, s, file);
                        continue;
                    }
                    for dir in file.ancestors().skip(1).take(4) {
                        if same(file, "package.json")
                            || file.ends_with("lib/bin.js")
                            || file.ends_with("dist/index.js")
                            || same(file, exe)
                        {
                            self.package(&rule, s, dir)
                        }
                        if p["sources"].as_array().unwrap().iter().any(|t| {
                            t["names"].as_array().is_some_and(|ns| {
                                ns.iter().any(|n| same(file, n.as_str().unwrap()))
                            })
                        }) {
                            self.package(
                                &rule,
                                s,
                                &dir.join("node_modules")
                                    .join(s["package"].as_str().unwrap()),
                            )
                        }
                    }
                } else if origin == "path" && same(file, exe) {
                    self.record(&rule, &json!({"type":"manual"}), file, None)
                }
                continue;
            }
            match origin {
                "npm" => {
                    for dir in dirs {
                        self.package(
                            &rule,
                            s,
                            &dir.join("node_modules")
                                .join(s["package"].as_str().unwrap()),
                        )
                    }
                }
                "managed_package" => {
                    let file = (self.location)(s["version_file"].as_str().unwrap());
                    if let Some(v) = self.scope.bounded_text(&file, 1024 * 1024) {
                        let v = v.trim();
                        if v.starts_with(|c: char| c.is_ascii_digit())
                            && v.chars()
                                .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
                        {
                            self.package(
                                &rule,
                                s,
                                &expand(
                                    &s["package_root"].as_str().unwrap().replace("${version}", v),
                                ),
                            )
                        }
                    }
                }
                "path" if !exe.is_empty() => {
                    for dir in dirs {
                        self.record(&rule, s, &dir.join(exe), None)
                    }
                }
                "known_path" => {
                    let path = expand(s["path"].as_str().unwrap());
                    if s["version_depth"] == 1 {
                        for sub in self.scope.children(&path) {
                            self.record(&rule, s, &sub.join(exe), None);
                            if self.scope.is_file(&sub)
                                && sub
                                    .file_name()
                                    .unwrap()
                                    .to_string_lossy()
                                    .starts_with(|c: char| c.is_ascii_digit())
                            {
                                self.record(&rule, s, &sub, None)
                            }
                        }
                    } else {
                        self.record(&rule, s, &path, None)
                    }
                }
                "winget" => {
                    let dir = (self.location)("${LOCALAPPDATA}/Microsoft/WinGet/Packages");
                    winget_entries(self.scope, &dir, s, |entry| {
                        self.record(&rule, s, entry, None)
                    });
                }
                "app_paths" | "appx" => {
                    for path in self.platform.system_paths(s) {
                        if same(&path, exe) {
                            self.record(&rule, s, &path, None)
                        }
                    }
                }
                _ => {}
            }
        }
    }
}
pub fn scan(platform: &impl DesktopPlatform, manual: Option<&Path>) -> Vec<Value> {
    let mut dirs = Vec::new();
    let local_drive;
    let batch;
    let scope = if let Some(file) = manual {
        let Some(scope) = Scope::selected(file).filter(|s| s.is_file(file)) else {
            return Vec::new();
        };
        scope
    } else {
        local_drive = platform.discovery_drive_filter();
        batch = paths::Batch::new(&local_drive);
        let scope = Scope::Automatic(&batch);
        dirs.push(expand("${APPDATA}/npm"));
        dirs.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()));
        dirs.retain(|p| scope.allows(p));
        dirs.sort();
        dirs.dedup();
        scope
    };
    let location = |template: &str| {
        if let Some(file) = manual
            && (matches!(scope, Scope::Share(_)) || template == paths::CURSOR_VERSIONS)
        {
            return paths::selected_location(file, template);
        }
        expand(template)
    };
    let mut scanner = Scanner {
        platform,
        scope,
        location: &location,
        manual,
        found: BTreeMap::new(),
    };
    for raw in [
        include_str!("../rules/antigravity.json"),
        include_str!("../rules/claude-code.json"),
        include_str!("../rules/codex.json"),
        include_str!("../rules/dsh.json"),
        include_str!("../rules/pi.json"),
    ] {
        scanner.rule(serde_json::from_str(raw).unwrap(), &dirs);
    }
    for raw in SESSION_RULES {
        scanner.session_rule(&serde_json::from_str(raw).unwrap(), &dirs);
    }
    scanner.found.into_values().collect()
}
