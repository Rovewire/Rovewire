//! Local authenticated transports. Native application RPC stays in adapters.
use crate::{DshHost, EndpointId, GatewayError, HostRuntime, host_registry::MANAGED_AGENTS};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) enum Connection {
    Framed(Arc<DshHost>),
    Executor(HostRuntime),
}

/// Registration and subsequent calls must agree on the identity of the one
/// authenticated installation behind a local connection.
pub(crate) fn described<'a>(reply: &'a Value, host: &str, request: &str) -> Option<&'a Value> {
    let result = &reply["result"];
    let profile = &result["hosts"][0];
    (reply["op"] == "host.describe"
        && reply["revision"] == 3
        && reply["request_id"] == request
        && reply.get("error").is_none()
        && result["hosts"].as_array()?.len() == 1
        && result["failures"].as_array()?.is_empty()
        && profile["host_ref"] == host
        && rovewire_protocol::manifest::validate(profile))
    .then_some(profile)
}

impl Connection {
    pub fn visible(&self, peer: EndpointId) -> bool {
        match self {
            Self::Framed(h) => h.visible(peer),
            Self::Executor(rt) => {
                rt.managed() || rt.settings().authorized_peers().contains(&peer.to_string())
            }
        }
    }
    pub fn permits(&self, peer: EndpointId, w: &str, write: bool, create: bool) -> bool {
        match self {
            Self::Framed(h) => {
                h.can_access(peer, w)
                    && (!write || h.can_write(peer, w))
                    && (!create || h.can_create(peer, w))
            }
            Self::Executor(rt) => {
                let p = rt.settings();
                p.can_read(w, peer)
                    && (!write || p.can_continue(w, peer))
                    && (!create || p.can_create(w, peer))
            }
        }
    }
    pub(crate) fn managed(&self) -> bool {
        match self {
            Self::Executor(rt) => rt.managed(),
            Self::Framed(host) => host.is_managed(),
        }
    }
    /// A workspace writer can use these bound controls only when the live
    /// adapter also advertises them. Never infer privileges from a host_ref.
    pub(crate) fn managed_control(&self, peer: EndpointId, w: &str, op: &str) -> bool {
        if !self.managed() || w.is_empty() || !self.permits(peer, w, true, false) {
            return false;
        }
        if let Self::Framed(host) = self
            && !host
                .desktop_agent
                .as_deref()
                .is_some_and(|agent| agent != "pi" && MANAGED_AGENTS.contains(&agent))
        {
            return false;
        }
        matches!(
            op,
            "model.list"
                | "model.select"
                | "reasoning.select"
                | "permission.list"
                | "permission.select"
                | "mode.list"
                | "mode.select"
                | "interaction.claim"
                | "interaction.read"
                | "interaction.respond"
                | "input.candidates"
                | "command.invoke"
                | "attempt.cancel"
                | "queue.update"
                | "session.resume"
                | "session.release"
                | "session.rename"
                | "session.archive"
                | "context.compact"
                | "changes.summary"
                | "changes.diff"
        )
    }

    pub async fn probe(&self, peer: EndpointId) -> Result<(), GatewayError> {
        match self {
            Self::Framed(h) => h.probe(peer).await,
            Self::Executor(rt) => {
                let rt = rt.clone();
                tokio::task::spawn_blocking(move || rt.bridge().probe(&peer.to_string()))
                    .await
                    .map_err(|_| GatewayError::unavailable())?
            }
        }
    }
    pub async fn exchange(&self, peer: EndpointId, data: Value) -> Result<Value, GatewayError> {
        match self {
            Self::Framed(h) => {
                h.exchange(peer, &json!({"op":"host_exchange","exchange":data}))
                    .await
            }
            Self::Executor(rt) => {
                let rt = rt.clone();
                tokio::task::spawn_blocking(move || rt.bridge().exchange(&peer.to_string(), &data))
                    .await
                    .map_err(|_| GatewayError::unavailable())?
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn framed_access_requires_an_explicit_workspace_and_peer() {
        let peer = crate::SecretKey::generate().public();
        let other = crate::SecretKey::generate().public();
        let host =
            |grants| DshHost::new("127.0.0.1:1".parse().unwrap(), "a".repeat(64), grants).unwrap();
        let framed = |host| Connection::Framed(Arc::new(host));
        let grants = HashMap::from([("w".into(), vec![peer])]);
        for denied in [
            framed(host(HashMap::new())),
            framed(host(grants.clone()).scoped(HashMap::new())),
            framed(host(grants.clone()).scoped(HashMap::from([("w".into(), vec![])]))),
        ] {
            assert!(!denied.visible(peer));
            assert!(!denied.permits(peer, "w", false, false));
            assert!(!denied.permits(peer, "w", true, false));
            assert!(!denied.permits(peer, "w", true, true));
        }
        let legacy = framed(host(grants.clone()));
        assert!(legacy.permits(peer, "w", true, true));
        assert!(!legacy.permits(peer, "other", false, false));
        assert!(!legacy.visible(other));
        assert!(!legacy.permits(other, "w", true, false));
        let scoped = framed(host(HashMap::new()).scoped(grants));
        assert!(scoped.permits(peer, "w", true, false));
        assert!(!scoped.permits(peer, "w", true, true));
    }

    #[test]
    fn managed_controls_require_a_registered_transport_and_a_workspace_writer() {
        let peer = crate::SecretKey::generate().public();
        let other = crate::SecretKey::generate().public();
        let grants = || HashMap::from([("w".into(), vec![peer])]);
        let host =
            || DshHost::new("127.0.0.1:1".parse().unwrap(), "a".repeat(64), grants()).unwrap();
        let framed = |host| Connection::Framed(Arc::new(host));
        let managed = || host().scoped(grants()).managed(grants());
        for agent in MANAGED_AGENTS.into_iter().filter(|agent| *agent != "pi") {
            let writer = framed(managed().desktop(agent));
            let denied = [
                framed(host().desktop(agent)),
                framed(
                    host()
                        .scoped(grants())
                        .managed(HashMap::new())
                        .desktop(agent),
                ),
                framed(
                    host()
                        .scoped(HashMap::new())
                        .managed(grants())
                        .desktop(agent),
                ),
                framed(managed()),
                framed(managed().desktop("pi")),
                framed(managed().desktop("unregistered")),
            ];
            for op in [
                "model.list",
                "model.select",
                "reasoning.select",
                "permission.list",
                "permission.select",
                "mode.list",
                "mode.select",
                "interaction.claim",
                "interaction.read",
                "interaction.respond",
                "input.candidates",
                "command.invoke",
                "changes.summary",
                "changes.diff",
                "attempt.cancel",
                "queue.update",
                "session.resume",
                "session.release",
            ] {
                assert!(writer.managed_control(peer, "w", op), "{agent} {op}");
                assert!(!writer.managed_control(other, "w", op));
                assert!(!writer.managed_control(peer, "other", op));
                assert!(!writer.managed_control(peer, "", op));
                assert!(denied.iter().all(|h| !h.managed_control(peer, "w", op)));
            }
            for op in [
                "workspace.restore",
                "extension.invoke",
                "history.revert",
                "future.op",
            ] {
                assert!(!writer.managed_control(peer, "w", op));
            }
        }
    }
}
