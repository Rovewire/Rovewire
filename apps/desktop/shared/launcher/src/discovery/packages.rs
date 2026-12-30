//! Resolve the package, not the text of a .cmd or .ps1 shim. Paths passed to
//! the OS come from pinned rules. Metadata can only select among those paths.
use super::{Scanner, Scope, same, windows::same_path};
use crate::platform::DesktopPlatform;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(super) fn version(value: &str) -> bool {
    let identifiers = |s: &str| {
        s.split('.').all(|part| {
            !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    };
    let mut build = value.splitn(2, '+');
    let mut release = build.next().unwrap().splitn(2, '-');
    let core = release.next().unwrap();
    value.len() < 80
        && core.split('.').count() == 3
        && core
            .split('.')
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && release.next().is_none_or(identifiers)
        && build.next().is_none_or(identifiers)
}

fn manifest(scope: Scope<'_>, root: &Path, name: &str) -> Option<Value> {
    let meta = scope.session_json(root, "package.json")?;
    if meta["name"] != name || !version(meta["version"].as_str()?) {
        return None;
    }
    for (field, expected) in [("os", "win32"), ("cpu", crate::WINDOWS_ARCH)] {
        if let Some(values) = meta.get(field)
            && !values.as_array()?.iter().any(|v| v == expected)
        {
            return None;
        }
    }
    Some(meta)
}

fn package_bin<'a>(meta: &Value, source: &'a Value) -> Option<&'a str> {
    let key = source["bin_key"].as_str()?;
    let bin = meta["bin"][key].as_str()?;
    let bin = bin.strip_prefix("./").unwrap_or(bin);
    source["entries"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .find(|e| *e == bin)
}

pub(super) fn modules_root(prefix: &Path) -> PathBuf {
    if same(prefix, ".bin")
        && let Some(modules) = prefix.parent().filter(|p| same(p, "node_modules"))
    {
        return modules.to_owned();
    }
    prefix.join("node_modules")
}

// A selected file may belong to the wrapper or to its hoisted platform
// package. Do this lexical check before opening any sibling manifests.
fn selected_module(file: &Path, modules: &Path, source: &Value) -> bool {
    ["package", "platform_package", "baseline_package"]
        .iter()
        .filter_map(|key| source[*key].as_str())
        .any(|name| {
            let root = modules.join(name);
            file.ancestors()
                .skip(1)
                .take(8)
                .any(|p| same_path(p, &root))
        })
}

fn platform_binary<'a>(
    scope: Scope<'_>,
    root: &Path,
    source: &Value,
    meta: &'a Value,
) -> Option<(PathBuf, &'a str)> {
    let name = source["package"].as_str()?;
    let modules = root.ancestors().nth(Path::new(name).components().count())?;
    let nested = root.join("node_modules");
    let mut packages = [
        source["platform_package"].as_str(),
        source["baseline_package"].as_str(),
    ];
    #[cfg(target_arch = "x86_64")]
    let prefer_baseline = !std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    let prefer_baseline = false;
    if prefer_baseline {
        packages.reverse();
    }
    for pkg in packages.into_iter().flatten() {
        let Some(pin) = meta["optionalDependencies"][pkg].as_str() else {
            continue;
        };
        for dir in [nested.as_path(), modules] {
            if !same(dir, "node_modules") {
                continue;
            }
            let platform = dir.join(pkg);
            let Some(info) = manifest(scope, &platform, pkg) else {
                continue;
            };
            if info["version"] != pin || info["os"].is_null() || info["cpu"].is_null() {
                continue;
            }
            if let Some(entry) = scope.owned_file(&platform, source["entry"].as_str()?)
                && scope.console(&entry)
            {
                // The exact pin was matched against this binary's own manifest.
                return Some((entry, pin));
            }
        }
    }
    None
}

fn resolve<'a>(
    scope: Scope<'_>,
    root: &Path,
    source: &Value,
    meta: &'a Value,
) -> Option<(PathBuf, &'a str)> {
    let bin = package_bin(meta, source)?;
    let version = meta["version"].as_str()?;
    if source["platform_package"].is_string() {
        // Recent OpenCode packages install a PE at bin/opencode.exe. Other
        // wrappers delegate to a nested or hoisted platform-specific package.
        if bin.ends_with(".exe")
            && let Some(entry) = scope.owned_file(root, bin)
            && scope.console(&entry)
        {
            return Some((entry, version));
        }
        if let Some(entry) = platform_binary(scope, root, source, meta) {
            return Some(entry);
        }
        // Early Copilot releases explicitly shipped index.js as their Node
        // fallback. Current npm packages require a platform binary.
        if source["package"] == "@github/copilot"
            && meta["files"]
                .as_array()
                .is_some_and(|files| files.iter().any(|file| file == "index.js"))
            && scope.owned_file(root, bin).is_some()
        {
            return Some((scope.owned_file(root, "index.js")?, version));
        }
        return None;
    }
    Some((scope.owned_file(root, bin)?, version))
}

fn shim_name<'a>(file: &'a Path, rule: &Value) -> Option<&'a str> {
    let ext = file.extension()?;
    if !ext.eq_ignore_ascii_case("cmd") && !ext.eq_ignore_ascii_case("ps1") {
        return None;
    }
    let sources = rule["platforms"][0]["sources"].as_array()?;
    let path = sources.iter().find(|s| s["type"] == "path")?;
    if path["names"]
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .any(|name| same(file, name))
    {
        return file.file_stem()?.to_str();
    }
    None
}

// The installer may append a repair identifier to the package version.
// Only the version before that suffix is compared with the validated manifest.
fn release_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.starts_with(|c: char| c.is_ascii_digit())
        && !value.ends_with('.')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

impl<P: DesktopPlatform> Scanner<'_, P> {
    fn npm_modules(&self, dirs: &[PathBuf]) -> impl Iterator<Item = PathBuf> {
        let configured = [
            "${NPM_CONFIG_PREFIX}",
            "${BUN_INSTALL}/install/global",
            "~/.bun/install/global",
        ]
        .into_iter()
        .map(self.location)
        .filter(move |dir| self.scope.allows(dir))
        .map(|dir| modules_root(&dir));
        dirs.iter().map(|dir| modules_root(dir)).chain(configured)
    }

    pub(super) fn session_package(&mut self, rule: &Value, source: &Value, dirs: &[PathBuf]) {
        let package = source["package"].as_str().unwrap();
        let shim = self.manual.and_then(|file| shim_name(file, rule));
        if source["type"] == "managed_package" {
            self.managed(rule, source, dirs, shim);
            return;
        }
        let mut roots = Vec::new();
        if let Some(file) = self.manual {
            if shim.is_some() {
                if let Some(parent) = file.parent() {
                    roots.push(modules_root(parent).join(package));
                }
            } else {
                // A selected package.json, real script or platform executable
                // must resolve back to exactly the file the user picked.
                for parent in file.ancestors().skip(1).take(8) {
                    if same(parent, "node_modules") && selected_module(file, parent, source) {
                        roots.push(parent.join(package));
                    }
                    if parent.ends_with(package) {
                        roots.push(parent.to_owned());
                    }
                }
            }
        } else {
            roots.extend(self.npm_modules(dirs).map(|dir| dir.join(package)));
            if rule["agent_id"] == "minimax-code" {
                for base in ["~/.minimax-code", "${MCODE_INSTALL_DIR}"] {
                    let prefix = (self.location)(base);
                    if self.scope.allows(&prefix) {
                        roots.push(modules_root(&prefix).join(package));
                    }
                }
            }
        }
        roots.sort();
        roots.dedup();
        for root in roots {
            // Never reclassify a retained release as an npm installation.
            if rule["agent_id"] == "minimax-code"
                && root.ancestors().nth(4).is_some_and(|p| same(p, "releases"))
            {
                continue;
            }
            self.resolved_package(rule, source, &root, shim, None);
        }
    }

    fn resolved_package(
        &mut self,
        rule: &Value,
        source: &Value,
        root: &Path,
        shim: Option<&str>,
        release: Option<&str>,
    ) {
        let Some(meta) = manifest(self.scope, root, source["package"].as_str().unwrap()) else {
            return;
        };
        if let Some(key) = release {
            // Repairs get a unique release directory without changing the
            // installed package version. Reject a pointer to a different build.
            let version = key.split_once("-repair-").map_or(key, |(v, _)| v);
            if meta["version"] != version {
                return;
            }
        } else if rule["agent_id"] == "minimax-code"
            && (self.manual.is_none() || shim.is_some())
            && let Some(prefix) = root.ancestors().nth(3)
            && !self.scope.missing_child(prefix, "current")
        {
            // A dispatcher or automatic scan follows this prefix's current
            // pointer. A directly picked npm script or manifest stays pinned.
            return;
        }
        let Some((entry, version)) = resolve(self.scope, root, source, &meta) else {
            return;
        };
        if let Some(command) = shim {
            // E.g. qoder and qodercn are aliases of different packages.
            if !meta["bin"].as_object().is_some_and(|bins| {
                bins.iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case(command) && v.is_string())
            }) {
                return;
            }
        } else if let Some(file) = self.manual
            && !self.scope.matches_file(file, &entry)
            && !self.scope.matches_file(file, &root.join("package.json"))
        {
            return;
        }
        let root: PathBuf = root.components().collect();
        self.record(rule, source, &entry, Some((&root, Some(version))));
    }

    fn managed(&mut self, rule: &Value, source: &Value, dirs: &[PathBuf], shim: Option<&str>) {
        let version_file = source["version_file"].as_str().unwrap();
        let base = version_file.strip_suffix("current").unwrap();
        let layout = source["package_root"]
            .as_str()
            .unwrap()
            .strip_prefix(base)
            .unwrap();
        let mut prefixes = Vec::new();
        if let Some(file) = self.manual {
            if shim.is_some() {
                let Some(parent) = file.parent() else {
                    return;
                };
                prefixes.extend(modules_root(parent).parent().map(Path::to_owned));
            } else {
                prefixes.extend(
                    file.ancestors()
                        .take(8)
                        .filter(|p| same(p, "releases"))
                        .filter_map(Path::parent)
                        .map(Path::to_owned),
                );
            }
        } else {
            prefixes.push((self.location)(base));
            prefixes.push((self.location)("${MCODE_INSTALL_DIR}"));
            let package = source["package"].as_str().unwrap();
            for modules in self.npm_modules(dirs) {
                let Some(prefix) = modules.parent() else {
                    continue;
                };
                if !self.scope.is_file(&prefix.join("current")) {
                    continue;
                }
                // Only read a PATH directory's current file for MiniMax installs.
                if self.scope.is_file(&prefix.join("mcode.cmd"))
                    || self.scope.is_file(&prefix.join("mcode.ps1"))
                    || self
                        .scope
                        .is_file(&modules.join(package).join("package.json"))
                {
                    prefixes.push(prefix.to_owned());
                }
            }
        }
        prefixes.sort();
        prefixes.dedup();
        for prefix in prefixes {
            let Some(value) = self
                .scope
                .owned_file(&prefix, "current")
                .and_then(|p| self.scope.bounded_text(&p, 256 * 1024))
            else {
                continue;
            };
            let key = value.trim();
            if !release_key(key) {
                continue;
            }
            let root = prefix.join(layout.replace("${version}", key));
            self.resolved_package(rule, source, &root, shim, Some(key));
        }
    }
}
