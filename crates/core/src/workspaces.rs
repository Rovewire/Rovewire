//! Local catalog planning. A match never authorizes a different installation.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspacePlan {
    pub roots: Vec<PathBuf>,
    pub installations: BTreeMap<String, Installation>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Installation {
    pub primary: PathBuf,
    pub primary_id: String,
    pub scope: Scope,
    pub discovered: Vec<PathBuf>,
    #[serde(default)]
    pub excluded: Vec<PathBuf>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Existing,
    All,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Mount {
    pub id: String,
    pub root: PathBuf,
    pub group: String,
    pub primary: bool,
}

fn canonical(path: &Path) -> Result<PathBuf, &'static str> {
    if !path.is_absolute() || !path.is_dir() {
        return Err("workspace_unavailable");
    }
    let root = path.canonicalize().map_err(|_| "workspace_unavailable")?;
    if root.parent().is_none() {
        return Err("invalid_workspace");
    }
    Ok(root)
}

fn key(path: &Path) -> Result<String, &'static str> {
    let text = path.to_str().ok_or("invalid_workspace")?;
    #[cfg(windows)]
    let text = &text.to_lowercase();
    use std::fmt::Write;
    let mut id = String::from("ws-");
    for byte in Sha256::digest(text.as_bytes()) {
        write!(id, "{byte:02x}").unwrap();
    }
    Ok(id)
}

impl WorkspacePlan {
    /// Explicit roots belong to the local workbench. Discoveries remain scoped
    /// to their installation until explicitly added to the workbench.
    pub fn resolve(self) -> Result<BTreeMap<String, Vec<Mount>>, &'static str> {
        if self.installations.len() > 128 || self.roots.len() > 1024 {
            return Err("workspace_limit");
        }
        let explicit = self
            .roots
            .iter()
            .map(|p| canonical(p))
            .collect::<Result<Vec<_>, _>>()?;
        let mut result = BTreeMap::new();
        for (name, host) in self.installations {
            let primary = canonical(&host.primary)?;
            let private = host
                .excluded
                .iter()
                .map(|p| canonical(p))
                .collect::<Result<Vec<_>, _>>()?;
            let mut seen = BTreeSet::new();
            let mut mounts = vec![];
            let discovered = host
                .discovered
                .iter()
                .filter(|_| host.scope == Scope::All)
                .filter_map(|p| canonical(p).ok());
            for root in std::iter::once(primary.clone())
                .chain(explicit.iter().cloned())
                .chain(discovered)
            {
                if private
                    .iter()
                    .any(|p| root.starts_with(p) || p.starts_with(&root))
                {
                    if root == primary {
                        return Err("workspace_private");
                    }
                    continue;
                }
                let group = key(&root)?;
                if !seen.insert(group.clone()) {
                    continue;
                }
                if mounts.len() >= 1024 {
                    return Err("workspace_limit");
                }
                let first = root == primary;
                mounts.push(Mount {
                    id: if first {
                        host.primary_id.clone()
                    } else {
                        group.clone()
                    },
                    root,
                    group,
                    primary: first,
                });
            }
            result.insert(name, mounts);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_defaults_aliases_and_missing_roots() {
        let base = std::env::current_dir().unwrap();
        let src = base.join("src");
        let other = base.join("../protocol");
        let make = |scope| Installation {
            primary: src.clone(),
            primary_id: "local".into(),
            scope,
            discovered: vec![other.clone(), other.join("."), base.join("missing-root")],
            excluded: vec![],
        };
        let mounts = WorkspacePlan {
            roots: vec![src.clone()],
            installations: BTreeMap::from([
                ("a".into(), make(Scope::All)),
                ("b".into(), make(Scope::Existing)),
            ]),
        }
        .resolve()
        .unwrap();
        assert_eq!(mounts["a"].len(), 2);
        assert_eq!(mounts["b"], mounts["a"][..1]);
        assert_eq!(mounts["b"][0].id, "local");
        let restricted = Installation {
            excluded: vec![other.clone()],
            ..make(Scope::All)
        };
        let plan = WorkspacePlan {
            roots: vec![other.clone()],
            installations: BTreeMap::from([("c".into(), restricted)]),
        };
        assert_eq!(plan.resolve().unwrap()["c"].len(), 1);
        assert!(canonical(Path::new("relative")).is_err());
    }
}
