//! Fail-closed requester, workspace and Agent Software Profile validation,
//! plus observable revocation of requesters and workspace grants.
//!
//! Clients address workspaces by workspace_id only. Canonical path + prefix
//! resolution is boundary validation, not a sandbox claim; real filesystem
//! isolation remains a host capability.
//!
//! Revocation is checked on every call that touches a Session, not only at
//! grant time. A revoked requester is refused from that point on; data already
//! delivered to a Persistent Replica is out of Core's reach and Core makes no
//! remote-erasure claim (see docs/design/r1-a-core-hardening.md).

use crate::CoreError;
use crate::canonical::{canonical_json, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Permissions {
    pub workspace_write: bool,
    pub network: bool,
    pub approval_policy: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AgentProfile {
    pub schema: String,
    pub software: String,
    pub permissions: Permissions,
    /// Optional extension bag. Unknown required semantics outside this bag are
    /// rejected by deny_unknown_fields before any dispatch.
    #[serde(default)]
    pub extensions: Option<Value>,
}

/// Current authorization state of one requester or one workspace grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Never granted.
    Unknown,
    Active,
    Revoked,
}

/// What a revocation applies to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RevocationScope {
    Member,
    Workspace { workspace_id: String },
}

/// One observable revocation decision. Records are append-only: re-admission
/// does not erase the history.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevocationRecord {
    pub revision: u64,
    pub requester: String,
    pub scope: RevocationScope,
}

#[derive(Clone, Debug, Default)]
pub struct Authority {
    members: BTreeSet<String>,
    workspaces: BTreeMap<String, PathBuf>,
    workspace_grants: BTreeSet<(String, String)>,
    attached: BTreeMap<String, (PathBuf, BTreeSet<String>)>,
    revoked_members: BTreeSet<String>,
    revoked_grants: BTreeSet<(String, String)>,
    revocations: Vec<RevocationRecord>,
    /// Host policy ceiling. Profiles asking for more are refused.
    pub allow_network: bool,
    pub allow_workspace_write: bool,
}

impl Authority {
    pub fn new(allow_network: bool, allow_workspace_write: bool) -> Self {
        Self {
            allow_network,
            allow_workspace_write,
            ..Default::default()
        }
    }

    /// Replace the runtime overlay atomically. Static grants and member revocations survive.
    pub fn attach_workspaces(
        &mut self,
        roots: Vec<(String, PathBuf, Vec<String>)>,
    ) -> Result<(), CoreError> {
        self.attached.clear();
        if roots
            .iter()
            .any(|(id, root, _)| self.workspaces.get(id).is_some_and(|p| p != root))
        {
            return Err(CoreError::WorkspaceDenied);
        }
        self.attached = roots
            .into_iter()
            .map(|(id, path, peers)| (id, (path, peers.into_iter().collect())))
            .collect();
        Ok(())
    }
    pub fn add_member(&mut self, requester: &str) {
        self.members.insert(requester.to_string());
    }

    pub fn add_workspace(&mut self, workspace_id: &str, root: PathBuf) {
        self.workspaces.insert(workspace_id.to_string(), root);
    }

    pub fn grant_workspace(&mut self, requester: &str, workspace_id: &str) {
        self.workspace_grants
            .insert((requester.to_string(), workspace_id.to_string()));
    }

    /// Withdraw a requester's membership. Every later authorization check for
    /// that requester fails with `CoreError::Revoked`.
    pub fn revoke_member(&mut self, requester: &str) -> u64 {
        self.revoked_members.insert(requester.to_string());
        self.record(requester, RevocationScope::Member)
    }

    /// Withdraw one workspace grant for one requester.
    pub fn revoke_workspace(&mut self, requester: &str, workspace_id: &str) -> u64 {
        self.revoked_grants
            .insert((requester.to_string(), workspace_id.to_string()));
        self.record(
            requester,
            RevocationScope::Workspace {
                workspace_id: workspace_id.to_string(),
            },
        )
    }

    /// Re-admit a previously revoked requester after review. The historical
    /// revocation record stays visible in `revocations`.
    pub fn restore_member(&mut self, requester: &str) {
        self.revoked_members.remove(requester);
    }

    /// Re-grant a previously revoked workspace grant. The historical record
    /// stays visible in `revocations`.
    pub fn restore_workspace(&mut self, requester: &str, workspace_id: &str) {
        self.revoked_grants
            .remove(&(requester.to_string(), workspace_id.to_string()));
    }

    fn record(&mut self, requester: &str, scope: RevocationScope) -> u64 {
        let revision = self.revocations.len() as u64 + 1;
        self.revocations.push(RevocationRecord {
            revision,
            requester: requester.to_string(),
            scope,
        });
        revision
    }

    /// Revision of the newest revocation decision; 0 before any revocation.
    pub fn revocation_revision(&self) -> u64 {
        self.revocations.len() as u64
    }

    pub fn revocations(&self) -> &[RevocationRecord] {
        &self.revocations
    }

    pub fn access(&self, requester: &str) -> Access {
        if self.revoked_members.contains(requester) {
            Access::Revoked
        } else if self.members.contains(requester) {
            Access::Active
        } else {
            Access::Unknown
        }
    }

    pub fn workspace_access(&self, requester: &str, workspace_id: &str) -> Access {
        if self
            .revoked_grants
            .contains(&(requester.to_string(), workspace_id.to_string()))
        {
            Access::Revoked
        } else if self
            .attached
            .get(workspace_id)
            .is_some_and(|(_, peers)| peers.contains(requester))
            || self
                .workspace_grants
                .contains(&(requester.to_string(), workspace_id.to_string()))
        {
            Access::Active
        } else {
            Access::Unknown
        }
    }

    pub fn check_member(&self, requester: &str) -> Result<(), CoreError> {
        match self.access(requester) {
            Access::Active => Ok(()),
            Access::Revoked => Err(CoreError::Revoked),
            Access::Unknown => Err(CoreError::MemberUnknown),
        }
    }

    pub fn check_workspace(&self, requester: &str, workspace_id: &str) -> Result<(), CoreError> {
        self.check_member(requester)?;
        match self.workspace_access(requester, workspace_id) {
            Access::Active => Ok(()),
            Access::Revoked => Err(CoreError::Revoked),
            Access::Unknown => Err(CoreError::WorkspaceDenied),
        }
    }

    /// Authorization for reading or extending one Session. Checked on every
    /// call so a revocation observed in the current Authority takes effect
    /// immediately for the next request.
    pub fn check_read(
        &self,
        requester: &str,
        owner: &str,
        workspace_id: &str,
    ) -> Result<(), CoreError> {
        self.check_member(requester)?;
        if owner != requester {
            // Fail closed before the workspace check so a stranger learns
            // nothing about the Session's workspace binding.
            return Err(CoreError::Forbidden);
        }
        self.check_workspace(requester, workspace_id)?;
        Ok(())
    }

    /// Resolve the canonical workspace root for an authorized requester.
    pub fn resolve_workspace(
        &self,
        requester: &str,
        workspace_id: &str,
    ) -> Result<PathBuf, CoreError> {
        self.check_member(requester)?;
        self.check_workspace(requester, workspace_id)?;
        let root = self
            .workspaces
            .get(workspace_id)
            .or_else(|| self.attached.get(workspace_id).map(|(p, _)| p))
            .ok_or(CoreError::WorkspaceDenied)?;
        root.canonicalize().map_err(|_| CoreError::WorkspaceDenied)
    }

    /// Validate that a relative workspace path stays inside the root. This is
    /// not filesystem confinement; it only rejects boundary escapes.
    pub fn check_relative_path(root: &Path, relative: &Path) -> Result<PathBuf, CoreError> {
        if relative.is_absolute()
            || relative
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(CoreError::WorkspaceDenied);
        }
        let candidate = root.join(relative);
        let canonical = candidate
            .canonicalize()
            .map_err(|_| CoreError::WorkspaceDenied)?;
        if canonical.starts_with(root) {
            Ok(canonical)
        } else {
            Err(CoreError::WorkspaceDenied)
        }
    }

    /// Validate the complete effective profile and return its canonical
    /// fingerprint. Escalations beyond host policy fail closed.
    pub fn validate_profile(
        &self,
        profile_json: &str,
    ) -> Result<(AgentProfile, String), CoreError> {
        let profile: AgentProfile =
            serde_json::from_str(profile_json).map_err(|_| CoreError::ProfileRejected)?;
        if profile.schema != "roverire.agent-profile.v1" {
            return Err(CoreError::ProfileRejected);
        }
        if profile.permissions.network && !self.allow_network {
            return Err(CoreError::ProfileEscalated);
        }
        if profile.permissions.workspace_write && !self.allow_workspace_write {
            return Err(CoreError::ProfileEscalated);
        }
        // Headless workers run without per-turn interactive prompts; an
        // on_request policy cannot be honored and is refused, not downgraded.
        if profile.permissions.approval_policy != "never" {
            return Err(CoreError::ProfileEscalated);
        }
        let digest = sha256_hex(profile.to_canonical_json().as_bytes());
        Ok((profile, digest))
    }
}

impl AgentProfile {
    /// Canonical effective profile: the digest input for profile_digest.
    pub fn to_canonical_json(&self) -> String {
        let value = serde_json::to_value(self).expect("profile serialization is infallible");
        canonical_json(&value)
    }
}

#[cfg(test)]
mod attached_tests {
    use super::*;
    #[test]
    fn runtime_removal_and_conflicts_do_not_restore_revoked_or_widen_static_access() {
        let mut a = Authority::default();
        a.add_member("peer");
        a.add_workspace("static", PathBuf::from("root"));
        a.grant_workspace("peer", "static");
        let runtime = || {
            (
                "dynamic".into(),
                PathBuf::from("project"),
                vec!["peer".into()],
            )
        };
        a.attach_workspaces(vec![runtime()]).unwrap();
        assert!(a.check_workspace("peer", "dynamic").is_ok());
        assert!(
            a.attach_workspaces(vec![("static".into(), PathBuf::from("different"), vec![])])
                .is_err()
        );
        assert!(a.check_workspace("peer", "dynamic").is_err());
        assert!(a.check_workspace("peer", "static").is_ok());
        a.revoke_workspace("peer", "dynamic");
        a.attach_workspaces(vec![runtime()]).unwrap();
        assert_eq!(a.workspace_access("peer", "dynamic"), Access::Revoked);
        a.attach_workspaces(vec![]).unwrap();
        assert!(a.check_workspace("peer", "static").is_ok());
    }
}
