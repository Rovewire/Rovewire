use std::{collections::HashMap, net::SocketAddr};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::wire::{MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, Reply, decode, encode, write_frame};
use crate::{EndpointId, ErrorCode, GatewayError};

pub const DSH_SESSION_V1: &str = "dsh_session_v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum DshSessionRequest {
    Catalog,
    Create {
        workspace_id: String,
        request_id: String,
    },
    Read {
        session_id: String,
        after: Option<u64>,
    },
    Submit {
        session_id: String,
        request_id: String,
        prompt: String,
    },
}

/// Bridge from the authenticated Gateway to the executor's local DSH adapter.
pub struct DshHost {
    address: SocketAddr,
    token: String,
    creation_grants: HashMap<String, Vec<EndpointId>>,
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
            address,
            token,
            creation_grants,
        })
    }

    pub(crate) async fn request(
        &self,
        peer: EndpointId,
        request: DshSessionRequest,
    ) -> Result<Value, GatewayError> {
        if let DshSessionRequest::Create { workspace_id, .. } = &request
            && !self.can_create(peer, workspace_id)
        {
            return Err(GatewayError::new(
                ErrorCode::GrantDenied,
                "workspace does not allow remote session creation",
            ));
        }
        let mut body = self.exchange(peer, &request).await?;
        if matches!(request, DshSessionRequest::Catalog) {
            let workspaces = body
                .get_mut("workspaces")
                .and_then(Value::as_array_mut)
                .ok_or_else(GatewayError::unavailable)?;
            for workspace in workspaces {
                let id = workspace
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(GatewayError::unavailable)?;
                let granted = self.can_create(peer, id);
                let record = workspace
                    .as_object_mut()
                    .ok_or_else(GatewayError::unavailable)?;
                record.insert("can_create".into(), Value::Bool(granted));
            }
        }
        Ok(body)
    }

    fn can_create(&self, peer: EndpointId, workspace: &str) -> bool {
        self.creation_grants
            .get(workspace)
            .is_some_and(|peers| peers.contains(&peer))
    }

    async fn exchange(
        &self,
        peer: EndpointId,
        request: &DshSessionRequest,
    ) -> Result<Value, GatewayError> {
        #[derive(Serialize)]
        struct LocalRequest<'a> {
            token: &'a str,
            peer: String,
            request: &'a DshSessionRequest,
        }
        let payload = encode(
            &LocalRequest {
                token: &self.token,
                peer: peer.to_string(),
                request,
            },
            MAX_REQUEST_BYTES + 256,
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
        let reply: Reply<Value> = decode(&bytes).map_err(|_| GatewayError::unavailable())?;
        reply.into_result()
    }
}
