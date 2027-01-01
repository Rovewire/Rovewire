//! Run blocking native Pi operations outside the single database worker.
//! Both admission and publication still go through the same Core authority.
use super::*;
use crate::host_bridge::CatalogData;

pub(crate) enum HostRequest {
    Catalog {
        host_ref: String,
    },
    Bind {
        request_id: String,
        session: HostCatalogSession,
        mode: HostAccessMode,
        max_entries: Option<u32>,
    },
    Create {
        request_id: String,
        host_ref: String,
        workspace_id: String,
        profile_json: String,
    },
}

enum Observation {
    Catalog(CatalogData),
    Open(OpenData),
    Created(OpenData, String),
}

impl HostRequest {
    pub(crate) fn host_ref(&self) -> &str {
        match self {
            Self::Catalog { host_ref } | Self::Create { host_ref, .. } => host_ref,
            Self::Bind { session, .. } => &session.host_ref,
        }
    }

    fn check<'a>(
        &self,
        node: &'a Node,
        requester: &str,
        pin: &Arc<()>,
    ) -> Result<&'a HostRuntime, GatewayError> {
        node.authority.check_member(requester)?;
        let host = node.host()?.select(self.host_ref())?;
        let deny = || GatewayError::new(ErrorCode::GrantDenied, "host or workspace access changed");
        if !Arc::ptr_eq(pin, &host.pin_job()) {
            return Err(deny());
        }
        let peer = Node::host_peer(requester)?;
        let settings = host.settings();
        match self {
            Self::Catalog { .. } => {}
            Self::Create { workspace_id, .. } => {
                if settings.workspace_root(workspace_id).is_none()
                    || !settings.can_create(workspace_id, peer)
                    || !settings.can_continue(workspace_id, peer)
                {
                    return Err(deny());
                }
            }
            Self::Bind {
                request_id,
                session,
                mode,
                ..
            } => {
                let workspace = &session.workspace_id;
                if settings.workspace_root(workspace).is_none()
                    || !settings.can_read(workspace, peer)
                    || (*mode == HostAccessMode::Continue
                        && !settings.can_continue(workspace, peer))
                {
                    return Err(deny());
                }
                node.core.check_host_bind(
                    requester,
                    request_id,
                    self.host_ref(),
                    workspace,
                    &session.native_session_id,
                    match mode {
                        HostAccessMode::Read => HostBindMode::Read,
                        HostAccessMode::Continue => HostBindMode::Continue,
                    },
                    &node.authority,
                )?;
            }
        }
        Ok(host)
    }

    fn load(&self, host: &HostRuntime, requester: &str) -> Result<Observation, GatewayError> {
        let bridge = host.bridge();
        Ok(match self {
            Self::Catalog { .. } => {
                Observation::Catalog(bridge.catalog(requester).map_err(|e| e.gateway())?)
            }
            Self::Bind {
                session,
                mode,
                max_entries,
                ..
            } => Observation::Open(
                bridge
                    .open(
                        requester,
                        Some(&session.workspace_id),
                        &session.native_session_id,
                        mode.as_str(),
                        None,
                        Some(max_entries.unwrap_or(64).clamp(1, 64)),
                        host.managed(),
                    )
                    .map_err(|e| e.gateway())?,
            ),
            Self::Create {
                workspace_id,
                request_id,
                profile_json,
                ..
            } => {
                let profile: Value = serde_json::from_str(profile_json).map_err(|_| {
                    GatewayError::new(ErrorCode::InvalidRequest, "profile_json is not valid JSON")
                })?;
                if profile["schema"] != "rovewire.agent-profile.v1" {
                    return Err(GatewayError::new(
                        ErrorCode::InvalidRequest,
                        "profile schema is not supported",
                    ));
                }
                let digest = sha256_hex(canonical_json(&profile).as_bytes());
                let open = bridge
                    .create(requester, workspace_id, request_id, Some(profile_json))
                    .map_err(|e| e.gateway())?;
                Observation::Created(open, digest)
            }
        })
    }

    fn commit(
        self,
        node: &Node,
        requester: &str,
        pin: &Arc<()>,
        data: Observation,
    ) -> Result<EncodedReply, GatewayError> {
        let host = self.check(node, requester, pin)?;
        let result = match (self, data) {
            (Self::Catalog { .. }, Observation::Catalog(catalog)) => {
                node.host_catalog(requester, host, catalog)?
            }
            (
                Self::Bind {
                    request_id,
                    session,
                    mode,
                    ..
                },
                Observation::Open(open),
            ) => node.host_bind(requester, host, &request_id, &session, mode, open)?,
            (
                Self::Create {
                    request_id,
                    workspace_id,
                    ..
                },
                Observation::Created(open, digest),
            ) => node.host_create_session(
                requester,
                host,
                &request_id,
                &workspace_id,
                &digest,
                open,
            )?,
            _ => return Err(GatewayError::unavailable()),
        };
        encode(&Reply::Ok(result), MAX_RESPONSE_BYTES).map(EncodedReply::plain)
    }
}

impl CoreService {
    pub(crate) async fn host_request(
        &self,
        requester: String,
        host: &HostRuntime,
        request: HostRequest,
    ) -> Result<EncodedReply, GatewayError> {
        let reservation = host.reserve_request().await;
        let pin = host.pin_job();
        // The first identity lookup can itself involve a slow native call.
        // Check Core membership and the current workspace *after* that wait.
        let host = host.clone();
        let (reservation, pin, requester, reference) = tokio::task::spawn_blocking(move || {
            let reference = host.host_ref(&requester).map_err(|e| e.gateway());
            (reservation, pin, requester, reference)
        })
        .await
        .map_err(|_| GatewayError::unavailable())?;
        if reference? != request.host_ref() {
            return Err(GatewayError::new(
                ErrorCode::NotFound,
                "requested host is not configured",
            ));
        }
        let (ready, wait) = oneshot::channel();
        let sender = {
            let admission = self.admission.lock().expect("core channel lock");
            admission
                .as_ref()
                .ok_or_else(GatewayError::unavailable)?
                .sender
                .clone()
        };
        self.enqueue(Job::Ingress(Box::new(move |node| {
            let result = request.check(node, &requester, &pin).cloned();
            let _ = ready.send(result.map(|host| (host, request, requester, pin)));
        })))?;
        let (host, request, requester, pin) =
            wait.await.map_err(|_| GatewayError::unavailable())??;
        let (reply, response) = oneshot::channel();
        // A dropped caller must not start queued work. After dispatch the
        // installation stays pinned through commit, even after a disconnect.
        // The sender keeps Core ingress open until this job drains on shutdown.
        tokio::task::spawn_blocking(move || {
            if reply.is_closed() {
                return;
            }
            let result = request.load(&host, &requester);
            let _ = sender.blocking_send(Job::Ingress(Box::new(move |node| {
                let _reservation = reservation;
                let result = result.and_then(|data| request.commit(node, &requester, &pin, data));
                let _ = reply.send(result);
            })));
        });
        response.await.map_err(|_| GatewayError::unavailable())?
    }
}
