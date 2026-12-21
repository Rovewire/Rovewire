//! Local authenticated transports. Native application RPC stays in adapters.
use crate::{DshHost, EndpointId, GatewayError, HostRuntime};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) enum Connection {
    Framed(Arc<DshHost>),
    Executor(HostRuntime),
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
}
