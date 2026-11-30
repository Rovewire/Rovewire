//! Fail-closed requester, workspace and Agent Software Profile validation.
//!
//! Clients address workspaces by workspace_id only. Canonical path + prefix
//! resolution is boundary validation, not a sandbox claim; real filesystem
//! isolation remains a host capability.

use crate::CoreError;
use crate::ids::sha256_hex;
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

#[derive(Clone, Debug, Default)]
pub struct Authority {
    members: BTreeSet<String>,
    workspaces: BTreeMap<String, PathBuf>,
    workspace_grants: BTreeSet<(String, String)>,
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

    pub fn check_member(&self, requester: &str) -> Result<(), CoreError> {
        if self.members.contains(requester) {
            Ok(())
        } else {
            Err(CoreError::MemberUnknown)
        }
    }

    /// Resolve the canonical workspace root for an authorized requester.
    pub fn resolve_workspace(
        &self,
        requester: &str,
        workspace_id: &str,
    ) -> Result<PathBuf, CoreError> {
        let root = self
            .workspaces
            .get(workspace_id)
            .ok_or(CoreError::WorkspaceDenied)?;
        if !self
            .workspace_grants
            .contains(&(requester.to_string(), workspace_id.to_string()))
        {
            return Err(CoreError::WorkspaceDenied);
        }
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
        let canonical = serde_json::to_string(&profile).map_err(|_| CoreError::ProfileRejected)?;
        Ok((profile, sha256_hex(canonical.as_bytes())))
    }
}

impl AgentProfile {
    pub fn to_canonical_json(&self) -> String {
        serde_json::to_string(self).expect("profile serialization is infallible")
    }
}
