use std::{collections::HashMap, net::SocketAddr};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::api::{
    ApiRequest, ApiResponse, HostAdmission, HostBindResponse, HostCatalog, HostCatalogSession,
    HostCreated, HostDescription, HostDescriptionList, HostPresentationSegment, HostReadResponse,
    HostWorkspaceAccess,
};
use crate::wire::{MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, Reply, decode, encode, write_frame};
use crate::{EndpointId, ErrorCode, GatewayError};

pub const DSH_SESSION_V1: &str = "dsh_session_v1";
pub(crate) const DSH_HOST_REF: &str = "dsh:local";
const OTHER_SESSIONS: &str = "__unregistered";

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

    pub(crate) async fn host_request(
        &self,
        peer: EndpointId,
        request: &ApiRequest,
    ) -> Result<Option<ApiResponse>, GatewayError> {
        let response = match request {
            ApiRequest::HostDescribe => ApiResponse::HostDescribe(HostDescriptionList {
                hosts: vec![HostDescription {
                    host_ref: DSH_HOST_REF.into(),
                    display_name: "DSH".into(),
                    operations: [
                        "host_catalog",
                        "host_bind",
                        "host_create_session",
                        "host_read",
                        "host_admit",
                    ]
                    .map(str::to_owned)
                    .into(),
                    constraints: json!({
                        "create_session": {"routing": "explicit_required"},
                        "busy": {"behavior": "native_queue"},
                        "presentation": {"segment_kinds": ["dsh.presentation.event"]}
                    }),
                }],
            }),
            ApiRequest::HostCatalog {
                host_refs,
                workspace_ids,
            } if host_refs.is_empty() || host_refs.iter().any(|host| host == DSH_HOST_REF) => {
                ApiResponse::HostCatalog(self.host_catalog(peer, workspace_ids).await?)
            }
            ApiRequest::HostBind {
                host_ref,
                native_session_id,
                mode,
                import_after,
                ..
            } if host_ref == DSH_HOST_REF => {
                if import_after.is_some() {
                    return Err(GatewayError::new(
                        ErrorCode::StaleCursor,
                        "Use host_read for the native presentation cursor",
                    ));
                }
                self.host_read(peer, native_session_id, None).await?;
                let session_id = session_identity(native_session_id);
                ApiResponse::HostBind(HostBindResponse {
                    binding_id: session_id.clone(),
                    session_id,
                    mode: *mode,
                    cursor: 0,
                    imported: None,
                    adaptation_complete: true,
                    gaps: Vec::new(),
                })
            }
            ApiRequest::HostCreateSession {
                host_ref,
                workspace_id,
                request_id,
                profile_json,
            } if host_ref == DSH_HOST_REF => {
                let profile: Value = serde_json::from_str(profile_json).map_err(|_| {
                    GatewayError::new(ErrorCode::InvalidRequest, "Invalid host profile")
                })?;
                if profile
                    != json!({"schema": "rovewire.agent-profile.v1", "workspace_id": workspace_id})
                {
                    return Err(GatewayError::new(
                        ErrorCode::UnsupportedCapability,
                        "DSH uses the native workspace profile",
                    ));
                }
                let data = self
                    .request(
                        peer,
                        DshSessionRequest::Create {
                            workspace_id: workspace_id.clone(),
                            request_id: request_id.replace('-', "").to_ascii_lowercase(),
                        },
                    )
                    .await?;
                let native_session_id = required_text(&data, "session_id")?.to_owned();
                let session_id = session_identity(&native_session_id);
                ApiResponse::HostCreateSession(HostCreated {
                    binding_id: session_id.clone(),
                    session_id,
                    native_session_id,
                    cursor: 0,
                    state: "accepted".into(),
                })
            }
            ApiRequest::HostRead {
                host_ref,
                native_session_id,
                after,
            } if host_ref == DSH_HOST_REF => {
                ApiResponse::HostRead(self.host_read(peer, native_session_id, *after).await?)
            }
            ApiRequest::HostAdmit {
                host_ref,
                native_session_id,
                request_id,
                prompt,
            } if host_ref == DSH_HOST_REF => {
                let data = self
                    .request(
                        peer,
                        DshSessionRequest::Submit {
                            session_id: native_session_id.clone(),
                            request_id: request_id.replace('-', "").to_ascii_lowercase(),
                            prompt: prompt.clone(),
                        },
                    )
                    .await?;
                let accepted = data["accepted"].as_bool().ok_or_else(|| {
                    GatewayError::new(
                        ErrorCode::OutcomeUnknown,
                        "Native admission did not return a verdict",
                    )
                })?;
                ApiResponse::HostAdmit(HostAdmission { accepted })
            }
            _ => return Ok(None),
        };
        Ok(Some(response))
    }

    async fn host_catalog(
        &self,
        peer: EndpointId,
        workspace_ids: &[String],
    ) -> Result<HostCatalog, GatewayError> {
        let data = self.request(peer, DshSessionRequest::Catalog).await?;
        let mut workspaces = Vec::new();
        let mut sessions = Vec::new();
        let selected =
            |id: &str| workspace_ids.is_empty() || workspace_ids.iter().any(|item| item == id);
        for workspace in data["workspaces"]
            .as_array()
            .ok_or_else(GatewayError::unavailable)?
        {
            let id = required_text(workspace, "id")?;
            if selected(id) {
                workspaces.push(HostWorkspaceAccess {
                    workspace_id: id.into(),
                    title: workspace["path"]
                        .as_str()
                        .or(workspace["title"].as_str())
                        .unwrap_or(id)
                        .into(),
                    can_read: true,
                    can_continue: true,
                    can_create: workspace["can_create"].as_bool().unwrap_or(false),
                });
            }
        }
        for session in data["sessions"]
            .as_array()
            .ok_or_else(GatewayError::unavailable)?
        {
            let workspace = session["workspace_id"].as_str().unwrap_or(OTHER_SESSIONS);
            if !selected(workspace) {
                continue;
            }
            sessions.push(HostCatalogSession {
                host_ref: DSH_HOST_REF.into(),
                native_session_id: required_text(session, "id")?.into(),
                workspace_id: workspace.into(),
                title: session["title"]
                    .as_str()
                    .unwrap_or("Untitled remote session")
                    .into(),
                busy: session["running"].as_bool().unwrap_or(false),
                created_at: "1970-01-01T00:00:00Z".into(),
                modified_at: session["modified_at"]
                    .as_str()
                    .unwrap_or("1970-01-01T00:00:00Z")
                    .into(),
                message_count: 0,
                binding: None,
            });
        }
        if sessions
            .iter()
            .any(|session| session.workspace_id == OTHER_SESSIONS)
        {
            workspaces.push(HostWorkspaceAccess {
                workspace_id: OTHER_SESSIONS.into(),
                title: "Other conversations".into(),
                can_read: true,
                can_continue: true,
                can_create: false,
            });
        }
        Ok(HostCatalog {
            workspaces,
            sessions,
        })
    }

    async fn host_read(
        &self,
        peer: EndpointId,
        native_session_id: &str,
        after: Option<u64>,
    ) -> Result<HostReadResponse, GatewayError> {
        let data = self
            .request(
                peer,
                DshSessionRequest::Read {
                    session_id: native_session_id.into(),
                    after,
                },
            )
            .await?;
        let events = data["events"]
            .as_array()
            .ok_or_else(GatewayError::unavailable)?;
        let mut cursor = after;
        let mut segments = Vec::with_capacity(events.len());
        for event in events {
            let next = cursor.map_or(Some(0), |cursor| cursor.checked_add(1));
            let sequence = event["seq"]
                .as_u64()
                .filter(|sequence| Some(*sequence) == next)
                .ok_or_else(|| {
                    GatewayError::new(
                        ErrorCode::InvalidRequest,
                        "Invalid native presentation sequence",
                    )
                })?;
            segments.push(HostPresentationSegment {
                cursor: sequence,
                kind: "dsh.presentation.event".into(),
                payload: event.clone(),
            });
            cursor = Some(sequence);
        }
        let native_cursor = data["cursor"]
            .as_i64()
            .ok_or_else(GatewayError::unavailable)?;
        if (native_cursor == -1 && cursor.is_some())
            || (native_cursor != -1 && u64::try_from(native_cursor).ok() != cursor)
        {
            return Err(GatewayError::new(
                ErrorCode::StaleCursor,
                "Invalid native presentation cursor",
            ));
        }
        Ok(HostReadResponse {
            segments,
            cursor,
            more: data["more"]
                .as_bool()
                .ok_or_else(GatewayError::unavailable)?,
            running: data["running"]
                .as_bool()
                .ok_or_else(GatewayError::unavailable)?,
        })
    }

    pub(crate) fn can_create(&self, peer: EndpointId, workspace: &str) -> bool {
        self.creation_grants
            .get(workspace)
            .is_some_and(|peers| peers.contains(&peer))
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
            request: &'a T,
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

fn required_text<'a>(value: &'a Value, key: &str) -> Result<&'a str, GatewayError> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(GatewayError::unavailable)
}

// Presentation and admission use the original native identity; this stable
// alias keeps host_bind compatible with the v1 session ID shape.
fn session_identity(native: &str) -> String {
    let digest: String = Sha256::digest(format!("{DSH_HOST_REF}/{native}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!(
        "{}-{}-4{}-a{}-{}",
        &digest[..8],
        &digest[8..12],
        &digest[13..16],
        &digest[17..20],
        &digest[20..32]
    )
}
