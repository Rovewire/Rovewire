//! Pinned Windows metadata. No commands, package managers or PATH shims run here.
use crate::platform::DesktopPlatform;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
};

fn children(dir: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .take(1024)
        .map(|e| e.path())
}
fn metadata(path: &Path) -> Option<String> {
    if !path.is_file() || path.metadata().ok()?.len() > 1024 * 1024 {
        return None;
    }
    fs::read_to_string(path).ok()
}
fn local(path: &Path) -> bool {
    path.is_absolute()
        && !path.to_string_lossy().starts_with(r"\\")
        && !path.iter().any(|x| x.eq_ignore_ascii_case("_npx"))
}
fn same(path: &Path, name: &str) -> bool {
    path.file_name()
        .is_some_and(|x| x.eq_ignore_ascii_case(name))
}
fn expand(s: &str) -> PathBuf {
    let mut s = s
        .replace('~', "${USERPROFILE}")
        .replace("${target}", "x86_64-pc-windows-msvc");
    for k in ["USERPROFILE", "LOCALAPPDATA", "APPDATA"] {
        if let Ok(v) = env::var(k) {
            s = s.replace(&format!("${{{k}}}"), &v)
        }
    }
    PathBuf::from(s)
}
struct Scanner<'a, P> {
    platform: &'a P,
    found: BTreeMap<String, Value>,
    manual: Option<&'a Path>,
}
impl<P: DesktopPlatform> Scanner<'_, P> {
    fn record(
        &mut self,
        rule: &Value,
        source: &Value,
        entry: &Path,
        package: Option<(&Path, &Value)>,
    ) {
        let id = rule["agent_id"].as_str().unwrap();
        let origin = source["type"].as_str().unwrap();
        if entry.to_str().is_none_or(|s| s.len() > 1024)
            || !local(entry)
            || !entry.is_file()
            || self.found.len() >= 256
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
        let key = format!("{id}-{:016x}-{file}", identity.volume);
        let row = self.found.entry(key.clone()).or_insert_with(|| {
            let kind = match origin {
                "appx" | "managed_package" => origin,
                _ if package.is_some() => "npm",
                _ => "native",
            };
            let version = package.and_then(|(_, v)| v["version"].as_str()).filter(|v| v.len() < 80);
            json!({
                "installation_id": key, "agent_id": id, "label": rule["display_name"],
                "platform":"windows", "runtime_env":"native", "arch":"x64", "kind":kind,
                "entry_path":entry, "display_path":entry, "package_root":package.map(|p| p.0),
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
        if !local(dir) {
            return;
        }
        let Some(meta) = metadata(&dir.join("package.json"))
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
                || meta["engines"]["node"] != identity["engines"]["node"]
            {
                return;
            }
            entries.push(dir.join(bin));
        } else if let Some(key) = identity["bin_key"].as_str() {
            if meta["bin"][key].as_str().is_none() {
                return;
            }
            entries.push(dir.join("dist/index.js"));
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
                    entries.push(root.join(expand(e.as_str().unwrap())))
                }
            }
        } else {
            entries.push(dir.join("claude.exe"))
        }
        for p in entries {
            self.record(rule, s, &p, Some((dir, &meta)))
        }
    }
    fn rule(&mut self, rule: Value, dirs: &[PathBuf]) {
        let p = &rule["platforms"][0];
        let exe = p["identity"]["executable"].as_str().unwrap_or("");
        for s in p["sources"].as_array().unwrap() {
            let origin = s["type"].as_str().unwrap();
            if let Some(file) = self.manual {
                if origin == "winget"
                    && same(file, expand(s["entry"].as_str().unwrap()).to_str().unwrap())
                {
                    self.record(&rule, s, file, None);
                } else if origin == "known_path"
                    && s["version_depth"] == 1
                    && file.parent() == Some(&expand(s["path"].as_str().unwrap()))
                    && file.file_name().is_some_and(|n| {
                        n.to_string_lossy()
                            .starts_with(|c: char| c.is_ascii_digit())
                    })
                {
                    self.record(&rule, s, file, None);
                } else if origin == "npm" {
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
                    if let Some(v) = metadata(&expand(s["version_file"].as_str().unwrap())) {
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
                    if s["version_depth"] == 1 && local(&path) {
                        for sub in children(&path) {
                            self.record(&rule, s, &sub.join(exe), None);
                            if sub.is_file()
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
                    let dir = expand("${LOCALAPPDATA}/Microsoft/WinGet/Packages");
                    let prefix = format!("{}_", s["package_id"].as_str().unwrap());
                    if local(&dir) {
                        for pkg in children(&dir).filter(|d| {
                            d.file_name()
                                .unwrap()
                                .to_string_lossy()
                                .starts_with(&prefix)
                        }) {
                            let name = expand(s["entry"].as_str().unwrap());
                            self.record(&rule, s, &pkg.join(&name), None);
                            for sub in children(&pkg) {
                                self.record(&rule, s, &sub.join(&name), None)
                            }
                        }
                    }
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
    let mut dirs = vec![expand("${APPDATA}/npm")];
    dirs.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| local(p)));
    let mut scanner = Scanner {
        platform,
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
    scanner.found.into_values().collect()
}
