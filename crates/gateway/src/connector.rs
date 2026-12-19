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
            Self::Framed(_) => true,
            Self::Executor(rt) => rt.settings().authorized_peers().contains(&peer.to_string()),
        }
    }
    pub fn permits(&self, peer: EndpointId, w: &str, write: bool, create: bool) -> bool {
        match self {
            Self::Framed(h) => h.can_access(peer, w, write) && (!create || h.can_create(peer, w)),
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
