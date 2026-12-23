use std::{collections::HashMap, net::SocketAddr};

use serde::Serialize;
use serde_json::{Value, json};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::wire::{MAX_RESPONSE_BYTES, Reply, decode, encode, write_frame};
use crate::{EndpointId, ErrorCode, GatewayError};
pub(crate) const DSH_HOST_REF: &str = "dsh:local";
/// Bridge from the authenticated Gateway to the executor's local DSH adapter.
pub struct DshHost {
    pub(crate) desktop_agent: Option<String>,
    address: SocketAddr,
    token: String,
    creation_grants: HashMap<String, Vec<EndpointId>>,
    writes: Option<HashMap<String, Vec<EndpointId>>>,
    access: Option<HashMap<String, Vec<EndpointId>>>,
}

impl DshHost {
    pub fn new(
        address: SocketAddr,
        token: String,
        creation_grants: HashMap<String, Vec<EndpointId>>,
    ) -> Result<Self, GatewayError> {
        if !address.ip().is_loopback()
            || address.port() == 0
            || token.len() != 64
            || !token.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "invalid local DSH adapter configuration",
            ));
        }
        Ok(Self {
            desktop_agent: None,
            address,
            token,
            creation_grants,
            writes: None,
            access: None,
        })
    }

    #[cfg(feature = "node-core")]
    pub(crate) fn managed(mut self, writes: HashMap<String, Vec<EndpointId>>) -> Self {
        self.writes = Some(writes);
        self
    }
    #[cfg(feature = "node-core")]
    pub(crate) fn desktop(mut self, agent: &str) -> Self {
        self.desktop_agent = Some(agent.to_owned());
        self
    }
    #[cfg(feature = "node-core")]
    pub(crate) fn is_managed(&self) -> bool {
        self.writes.is_some()
    }

    pub(crate) fn can_write(&self, peer: EndpointId, w: &str) -> bool {
        self.writes
            .as_ref()
            .is_none_or(|m| m.get(w).is_some_and(|v| v.contains(&peer)))
    }
    pub fn scoped(mut self, access: HashMap<String, Vec<EndpointId>>) -> Self {
        self.access = Some(access);
        self
    }

    // Legacy dsh_host has only creation_grants. An explicit session_hosts
    // workspace map always takes precedence, even when it is empty.
    fn workspace_grants(&self) -> &HashMap<String, Vec<EndpointId>> {
        self.access.as_ref().unwrap_or(&self.creation_grants)
    }

    pub(crate) fn visible(&self, peer: EndpointId) -> bool {
        self.writes.is_some()
            || self
                .workspace_grants()
                .values()
                .any(|peers| peers.contains(&peer))
    }

    pub(crate) fn can_access(&self, peer: EndpointId, w: &str) -> bool {
        self.workspace_grants()
            .get(w)
            .is_some_and(|peers| peers.contains(&peer))
    }
    pub(crate) fn can_create(&self, peer: EndpointId, workspace: &str) -> bool {
        self.creation_grants
            .get(workspace)
            .is_some_and(|peers| peers.contains(&peer))
    }

    pub(crate) async fn probe(&self, peer: EndpointId) -> Result<(), GatewayError> {
        if self.exchange(peer, &json!({"op":"hello"})).await?
            != json!({"capability":"host_session_v1_r3","method":"host_exchange","revision":3})
        {
            return Err(GatewayError::unavailable());
        }
        Ok(())
    }
    pub(crate) async fn exchange<T: Serialize>(
        &self,
        peer: EndpointId,
        request: &T,
    ) -> Result<Value, GatewayError> {
        #[derive(Serialize)]
        struct LocalRequest<'a, T> {
            token: &'a str,
            peer: String,
            revision: u8,
            command: &'a T,
        }
        let payload = encode(
            &LocalRequest {
                token: &self.token,
                peer: peer.to_string(),
                revision: 3,
                command: request,
            },
            24 * 1024 * 1024,
        )?;
        let mut stream = TcpStream::connect(self.address)
            .await
            .map_err(|_| GatewayError::unavailable())?;
        write_frame(&mut stream, &payload).await?;
        stream
            .shutdown()
            .await
            .map_err(|_| GatewayError::unavailable())?;
        let size = stream
            .read_u32()
            .await
            .map_err(|_| GatewayError::unavailable())? as usize;
        if size == 0 || size > MAX_RESPONSE_BYTES {
            return Err(GatewayError::new(
                ErrorCode::PayloadTooLarge,
                "invalid DSH adapter reply size",
            ));
        }
        let mut bytes = vec![0; size];
        stream
            .read_exact(&mut bytes)
            .await
            .map_err(|_| GatewayError::unavailable())?;
        if !rovewire_protocol::exchange::strict_json(&bytes) {
            return Err(GatewayError::unavailable());
        }
        let reply: Reply<Value> = decode(&bytes).map_err(|_| GatewayError::unavailable())?;
        reply.into_result()
    }
}
