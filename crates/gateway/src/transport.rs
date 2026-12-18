use std::collections::HashSet;
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use iroh::Endpoint;
use iroh::endpoint::{
    BindError, Connection, QuicTransportConfig, RecvStream, SendStream, VarInt, presets,
};
use rovewire_protocol::{Decision, Hello, negotiate};
use tokio::runtime::Handle;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;
use tokio::time::timeout;

#[cfg(feature = "node-core")]
use crate::CoreConfig;
use crate::api::{HOST_NATIVE_SESSION_V1, HOST_SESSION_V1, SUPPORTED};
#[cfg(feature = "node-core")]
use crate::core_service::{CoreService, Windows};
#[cfg(feature = "node-core")]
use crate::dsh::DSH_HOST_REF;
#[cfg(feature = "node-core")]
use crate::host_bridge::HostRuntime;
use crate::wire::{
    ALPN, EncodedReply, MAX_HELLO_BYTES, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, Reply, decode,
    encode, read_message, write_frame,
};
use crate::{
    ApiRequest, ApiResponse, DSH_SESSION_V1, DshHost, EndpointAddr, EndpointId, ErrorCode,
    GatewayError, HelloOffer, RelayMode, SecretKey,
};

#[cfg(feature = "node-core")]
mod exchange;
use rovewire_protocol::exchange::{CAPABILITY, Exchange};
const MAX_LINKS: usize = 16;
const MAX_CALLS_PER_DIRECTION: usize = 8;
pub(crate) const DEFAULT_DEADLINE: Duration = Duration::from_secs(30);
const LINK_CLOSED: VarInt = VarInt::from_u32(0);

#[derive(Clone, Copy, Default)]
pub enum DirectMode {
    #[default]
    Default,
    Bind(SocketAddr),
    Disabled,
}

pub struct GatewayConfig {
    pub secret_key: Option<SecretKey>,
    pub allowed_peers: HashSet<EndpointId>,
    pub relay_mode: RelayMode,
    pub direct: DirectMode,
    /// Upper bound for a call, negotiation, or shutdown wait.
    pub deadline: Duration,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            secret_key: None,
            allowed_peers: HashSet::new(),
            relay_mode: RelayMode::Default,
            direct: DirectMode::Default,
            deadline: DEFAULT_DEADLINE,
        }
    }
}

struct State {
    #[cfg(feature = "node-core")]
    r2: Option<exchange::Runtime>,
    endpoint: Endpoint,
    allowed_peers: HashSet<EndpointId>,
    deadline: Duration,
    links: Arc<Semaphore>,
    dsh: Option<DshHost>,
    #[cfg(feature = "node-core")]
    host: Option<HostRuntime>,
    #[cfg(feature = "node-core")]
    core: Option<CoreService>,
}

/// Owns an embedded Gateway. The owner shuts down the endpoint and Core worker.
pub struct Gateway {
    handle: GatewayHandle,
    runtime: Handle,
}

/// A shared attachment to an embedded Gateway. Dropping it detaches that handle.
#[derive(Clone)]
pub struct GatewayHandle(Arc<State>);

impl Gateway {
    /// Bind an endpoint for remote RPC without a local Core service.
    pub async fn bind(config: GatewayConfig) -> Result<Self, GatewayError> {
        let mut builder = Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(config.relay_mode)
            .transport_config(
                QuicTransportConfig::builder()
                    .max_concurrent_bidi_streams(VarInt::from_u32(MAX_CALLS_PER_DIRECTION as u32))
                    .max_concurrent_uni_streams(VarInt::from_u32(0))
                    .stream_receive_window(VarInt::from_u32(128 * 1024))
                    .receive_window(VarInt::from_u32(512 * 1024))
                    .send_window(512 * 1024)
                    .build(),
            );
        if let Some(key) = config.secret_key {
            builder = builder.secret_key(key);
        }
        builder = match config.direct {
            DirectMode::Default => builder,
            // Iroh retains the other address family by default, including wildcard IPv6.
            DirectMode::Bind(addr) if addr.ip().is_loopback() => builder
                .clear_ip_transports()
                .bind_addr(addr)
                .map_err(|_| GatewayError::unavailable())?,
            DirectMode::Bind(addr) => builder
                .bind_addr(addr)
                .map_err(|_| GatewayError::unavailable())?,
            DirectMode::Disabled => builder.clear_ip_transports(),
        };
        let endpoint = deadline(config.deadline, async {
            builder
                .bind()
                .await
                .map_err(|error| match (config.direct, error) {
                    (DirectMode::Bind(addr), BindError::Sockets { source, .. })
                        if source.kind() == ErrorKind::AddrInUse =>
                    {
                        GatewayError::new(
                            ErrorCode::GatewayUnavailable,
                            format!(
                                "cannot bind Gateway UDP address {addr}: address already in use"
                            ),
                        )
                    }
                    _ => GatewayError::unavailable(),
                })
        })
        .await?;
        let handle = GatewayHandle(Arc::new(State {
            #[cfg(feature = "node-core")]
            r2: None,
            endpoint,
            allowed_peers: config.allowed_peers,
            deadline: config.deadline,
            links: Arc::new(Semaphore::new(MAX_LINKS)),
            dsh: None,
            #[cfg(feature = "node-core")]
            host: None,
            #[cfg(feature = "node-core")]
            core: None,
        }));
        Ok(Self {
            handle,
            runtime: Handle::current(),
        })
    }

    /// Bind with a local Core. An executor enables new turn execution.
    #[cfg(feature = "node-core")]
    pub async fn bind_with_core(
        config: GatewayConfig,
        core: CoreConfig,
    ) -> Result<Self, GatewayError> {
        let mut gateway = Self::bind(config).await?;
        let state = Arc::get_mut(&mut gateway.handle.0).expect("gateway has no attachments yet");
        state.core = Some(deadline(state.deadline, CoreService::start(core)).await?);
        Ok(gateway)
    }

    pub fn attach(&self) -> GatewayHandle {
        self.handle.clone()
    }

    /// Revoke a member in the running Node Core and return the Authority revision.
    /// The owner must retain this decision when provisioning a replacement Core.
    #[cfg(feature = "node-core")]
    pub async fn revoke_member(&self, requester: EndpointId) -> Result<u64, GatewayError> {
        let state = &self.handle.0;
        let core = state.core.as_ref().ok_or_else(GatewayError::unavailable)?;
        deadline(state.deadline, core.revoke_member(requester.to_string())).await
    }

    /// Install the DSH bridge before sharing the Gateway's first attachment.
    pub fn with_dsh_host(mut self, host: DshHost) -> Result<Self, GatewayError> {
        let state = Arc::get_mut(&mut self.handle.0).ok_or_else(GatewayError::unavailable)?;
        state.dsh = Some(host);
        Ok(self)
    }

    /// Install the local Pi host runtime before sharing the Gateway's first
    /// attachment. With a runtime installed the Gateway accepts and offers the
    /// optional `host_session_v1` capability.
    #[cfg(feature = "node-core")]
    pub async fn with_host_session(mut self, runtime: HostRuntime) -> Result<Self, GatewayError> {
        if let Some(core) = &self.handle.0.core {
            core.install_host(runtime.clone()).await?;
        }
        let state = Arc::get_mut(&mut self.handle.0).ok_or_else(GatewayError::unavailable)?;
        state.host = Some(runtime);
        Ok(self)
    }

    /// Enable only for explicitly configured R2 local bridges.
    #[cfg(feature = "node-core")]
    pub fn with_r2(
        mut self,
        path: &std::path::Path,
        dsh: bool,
        pi: bool,
    ) -> Result<Self, GatewayError> {
        let state = Arc::get_mut(&mut self.handle.0).ok_or_else(GatewayError::unavailable)?;
        if !dsh && !pi
            || dsh && state.dsh.is_none()
            || pi && (state.host.is_none() || state.core.is_none())
        {
            return Err(GatewayError::unavailable());
        }
        state.r2 = Some(exchange::Runtime::open(path, dsh, pi)?);
        Ok(self)
    }

    pub async fn dispose(self) -> Result<(), GatewayError> {
        let state = &self.handle.0;
        state.stop_admission();
        deadline(state.deadline, async {
            state.endpoint.close().await;
            #[cfg(feature = "node-core")]
            if let Some(core) = &state.core {
                core.wait().await?;
            }
            Ok(())
        })
        .await
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let state = &self.handle.0;
        state.stop_admission();
        if !state.endpoint.is_closed() {
            let endpoint = state.endpoint.clone();
            self.runtime.spawn(async move { endpoint.close().await });
        }
    }
}

impl State {
    fn stop_admission(&self) {
        self.links.close();
        #[cfg(feature = "node-core")]
        if let Some(service) = &self.core {
            service.stop();
        }
    }

    fn link_slot(&self) -> Result<OwnedSemaphorePermit, GatewayError> {
        self.links
            .clone()
            .try_acquire_owned()
            .map_err(|error| match error {
                tokio::sync::TryAcquireError::Closed => GatewayError::unavailable(),
                tokio::sync::TryAcquireError::NoPermits => {
                    GatewayError::overloaded("link limit reached")
                }
            })
    }
}

impl GatewayHandle {
    pub fn addr(&self) -> EndpointAddr {
        self.0.endpoint.addr()
    }

    pub fn is_closed(&self) -> bool {
        self.0.endpoint.is_closed()
    }

    pub async fn online(&self) -> Result<(), GatewayError> {
        deadline(self.0.deadline, async {
            tokio::select! {
                _ = self.0.endpoint.closed() => Err(GatewayError::unavailable()),
                _ = self.0.endpoint.online() => Ok(()),
            }
        })
        .await
    }

    pub fn detach(self) {}

    pub async fn dial(&self, remote: EndpointAddr) -> Result<Peer, GatewayError> {
        #[cfg(feature = "node-core")]
        let offer = if self.0.host.is_some() {
            HelloOffer::with_host_session()
        } else {
            HelloOffer::default()
        };
        #[cfg(not(feature = "node-core"))]
        let offer = HelloOffer::default();
        self.dial_with_offer(remote, offer).await
    }

    pub async fn dial_with_offer(
        &self,
        remote: EndpointAddr,
        offer: HelloOffer,
    ) -> Result<Peer, GatewayError> {
        if !self.0.allowed_peers.contains(&remote.id) {
            return Err(GatewayError::authentication());
        }
        let slot = self.0.link_slot()?;
        deadline(self.0.deadline, async {
            let conn = self
                .0
                .endpoint
                .connect(remote, ALPN)
                .await
                .map_err(|_| GatewayError::disconnected())?;
            match dial_negotiate(&conn, &offer).await {
                Ok(selected) => Ok(self.serve(conn, selected, slot)),
                Err(error) => {
                    close(&conn);
                    Err(error)
                }
            }
        })
        .await
    }

    /// Accepts one connection and starts its RPC service. Call concurrently
    /// when multiple handshake slots are needed.
    pub async fn accept(&self) -> Result<Peer, GatewayError> {
        let incoming = self
            .0
            .endpoint
            .accept()
            .await
            .ok_or_else(GatewayError::unavailable)?;
        let slot = match self.0.link_slot() {
            Ok(slot) => slot,
            Err(error) => {
                incoming.refuse();
                return Err(error);
            }
        };
        deadline(self.0.deadline, async {
            let conn = incoming.await.map_err(|_| GatewayError::disconnected())?;
            let authenticated = self.0.allowed_peers.contains(&conn.remote_id());
            #[cfg(feature = "node-core")]
            let host_available = self.0.host.is_some();
            #[cfg(not(feature = "node-core"))]
            let host_available = false;
            #[cfg(feature = "node-core")]
            let r2 = self.0.r2.is_some();
            #[cfg(not(feature = "node-core"))]
            let r2 = false;
            match accept_negotiate(
                &conn,
                authenticated,
                self.0.dsh.is_some(),
                host_available,
                r2,
            )
            .await
            {
                Ok(selected) => Ok(self.serve(conn, selected, slot)),
                Err(error) => {
                    close(&conn);
                    Err(error)
                }
            }
        })
        .await
    }

    fn serve(&self, conn: Connection, selected: Vec<String>, slot: OwnedSemaphorePermit) -> Peer {
        let link = Arc::new(Link {
            #[cfg(feature = "node-core")]
            requester: conn.remote_id().to_string(),
            conn,
            selected,
            outgoing: Semaphore::new(MAX_CALLS_PER_DIRECTION),
            #[cfg(feature = "node-core")]
            windows: Arc::new(Windows::default()),
            deadline: self.0.deadline,
        });
        tokio::spawn(serve_link(link.clone(), self.0.clone(), slot));
        Peer(link)
    }
}

struct Link {
    conn: Connection,
    #[cfg(feature = "node-core")]
    requester: String,
    selected: Vec<String>,
    outgoing: Semaphore,
    #[cfg(feature = "node-core")]
    windows: Arc<Windows>,
    deadline: Duration,
}

/// Both sides of a negotiated link can open a request stream.
#[derive(Clone)]
pub struct Peer(Arc<Link>);

impl Peer {
    pub fn id(&self) -> EndpointId {
        self.0.conn.remote_id()
    }

    pub fn capabilities(&self) -> &[String] {
        &self.0.selected
    }

    /// Operation errors remain structured and are distinct from transport errors.
    pub async fn exchange(
        &self,
        request: Exchange,
    ) -> Result<Result<serde_json::Value, serde_json::Value>, GatewayError> {
        request
            .validate()
            .map_err(|code| GatewayError::new(ErrorCode::InvalidRequest, code))?;
        let ApiResponse::HostExchange(mut v) = self
            .call(ApiRequest::HostExchange(Box::new(request)))
            .await?
        else {
            return Err(GatewayError::unavailable());
        };
        Ok(if v.get("error").is_some() {
            Err(v["error"].take())
        } else {
            Ok(v)
        })
    }

    pub async fn call(&self, request: ApiRequest) -> Result<ApiResponse, GatewayError> {
        let link = &self.0;
        request.check_capabilities(&link.selected)?;
        let _slot = link
            .outgoing
            .try_acquire()
            .map_err(|_| GatewayError::overloaded("outbound call limit reached"))?;
        let bytes = encode(&request, MAX_REQUEST_BYTES)?;
        deadline(link.deadline, async {
            let (mut send, mut receive) = link
                .conn
                .open_bi()
                .await
                .map_err(|_| GatewayError::disconnected())?;
            send_message(&mut send, &bytes).await?;
            let reply: Reply<ApiResponse> =
                crate::wire::read_checked(&mut receive, MAX_RESPONSE_BYTES, |_| {
                    matches!(request, ApiRequest::HostExchange(_))
                })
                .await?;
            let response = reply.into_result()?;
            if let ApiRequest::HostExchange(x) = &request
                && !matches!(&response,ApiResponse::HostExchange(v) if x.matches(v))
            {
                return Err(GatewayError::new(
                    ErrorCode::InvalidRequest,
                    "mismatched exchange reply",
                ));
            }
            Ok(response)
        })
        .await
    }

    /// Closes this link and fails its pending calls. The endpoint stays online.
    pub fn detach(self) {
        close(&self.0.conn);
    }
}

async fn dial_negotiate(
    conn: &Connection,
    offer: &HelloOffer,
) -> Result<Vec<String>, GatewayError> {
    let body = encode(offer, MAX_HELLO_BYTES)?;
    let (mut send, mut receive) = conn
        .open_bi()
        .await
        .map_err(|_| GatewayError::disconnected())?;
    send_message(&mut send, &body).await?;
    let reply: Reply<Vec<String>> = read_message(&mut receive, MAX_HELLO_BYTES).await?;
    let selected = reply.into_result()?;
    let names: Vec<_> = selected.iter().map(String::as_str).collect();
    let expected = select(decode::<Hello>(&body)?, &names)?;
    if expected == selected && (!names.contains(&CAPABILITY) || names.contains(&HOST_SESSION_V1)) {
        Ok(selected)
    } else {
        Err(GatewayError::new(
            ErrorCode::InvalidRequest,
            "invalid capability selection",
        ))
    }
}

async fn accept_negotiate(
    conn: &Connection,
    authenticated: bool,
    dsh_available: bool,
    host_available: bool,
    r2: bool,
) -> Result<Vec<String>, GatewayError> {
    let (mut send, mut receive) = conn
        .accept_bi()
        .await
        .map_err(|_| GatewayError::disconnected())?;
    let hello = read_message::<Hello>(&mut receive, MAX_HELLO_BYTES).await;
    let result = if authenticated {
        hello.and_then(|hello| {
            let mut supported = SUPPORTED.to_vec();
            let native_host = dsh_available
                && hello.offers(HOST_SESSION_V1)
                && hello.offers(HOST_NATIVE_SESSION_V1);
            if dsh_available {
                supported.push(DSH_SESSION_V1);
            }
            if native_host {
                supported.push(HOST_NATIVE_SESSION_V1);
            }
            if host_available {
                supported.push(crate::HOST_ATTACHMENTS_V1);
            }
            let session2 = r2 && hello.offers(HOST_SESSION_V1) && hello.offers(CAPABILITY);
            if session2 {
                supported.push(CAPABILITY);
            }
            if host_available || native_host || session2 {
                supported.push(HOST_SESSION_V1);
            }
            select(hello, &supported)
        })
    } else {
        Err(GatewayError::authentication())
    };
    let bytes = encode(&Reply::from(result.clone()), MAX_HELLO_BYTES)?;
    send_message(&mut send, &bytes).await?;
    if result.is_err() {
        // Let the peer receive the typed rejection before closing the link.
        let _ = send.stopped().await;
    }
    result
}

fn select(hello: Hello, supported: &[&str]) -> Result<Vec<String>, GatewayError> {
    match negotiate(&hello, supported) {
        Decision::Accepted(names) => Ok(names),
        Decision::UnsupportedFeature(name) => {
            Err(GatewayError::new(ErrorCode::UnsupportedCapability, name))
        }
        Decision::UnsupportedRevision => Err(GatewayError::new(
            ErrorCode::UnsupportedCapability,
            "gateway revision",
        )),
        Decision::InvalidHello => Err(GatewayError::new(
            ErrorCode::InvalidRequest,
            "invalid hello",
        )),
    }
}

async fn serve_link(link: Arc<Link>, state: Arc<State>, _slot: OwnedSemaphorePermit) {
    let mut calls = JoinSet::new();
    loop {
        tokio::select! {
            _ = link.conn.closed() => return,
            _ = calls.join_next(), if !calls.is_empty() => {},
            stream = link.conn.accept_bi(), if calls.len() < MAX_CALLS_PER_DIRECTION => {
                let Ok((send, receive)) = stream else { return };
                calls.spawn(serve_call(link.clone(), state.clone(), send, receive));
            }
        }
    }
}

async fn serve_call(
    link: Arc<Link>,
    state: Arc<State>,
    mut send: SendStream,
    mut receive: RecvStream,
) {
    let request = deadline(
        link.deadline,
        crate::wire::read_checked(&mut receive, MAX_REQUEST_BYTES, |r| {
            matches!(r, ApiRequest::HostExchange(_))
        }),
    )
    .await;
    let result = match request {
        Ok(request) => deadline(link.deadline, dispatch(&link, &state, request)).await,
        Err(error) if error.code == ErrorCode::Disconnected => return,
        Err(error) => Err(error),
    };
    let payload = result.or_else(|error| {
        encode(&Reply::<ApiResponse>::Error(error), MAX_RESPONSE_BYTES).map(EncodedReply::plain)
    });
    let sent = deadline(link.deadline, async {
        let payload = payload?;
        write_frame(&mut send, &payload.bytes).await?;
        payload.finish(|| send.finish().map_err(|_| GatewayError::disconnected()))
    })
    .await;
    if sent.is_err() {
        close(&link.conn);
    }
}

async fn dispatch(
    link: &Link,
    state: &State,
    request: ApiRequest,
) -> Result<EncodedReply, GatewayError> {
    request.check_capabilities(&link.selected)?;
    if let ApiRequest::HostExchange(x) = request {
        #[cfg(feature = "node-core")]
        if let Some(rt) = &state.r2 {
            let reply = rt.exchange(state, link, &x).await;
            return encode(
                &Reply::Ok(ApiResponse::HostExchange(reply)),
                MAX_RESPONSE_BYTES,
            )
            .map(EncodedReply::plain);
        }
        let _ = x;
        return Err(GatewayError::new(
            ErrorCode::UnsupportedCapability,
            CAPABILITY,
        ));
    }
    if link
        .selected
        .iter()
        .any(|capability| capability == HOST_NATIVE_SESSION_V1)
    {
        let peer = link.conn.remote_id();
        if !state.allowed_peers.contains(&peer) {
            return Err(GatewayError::authentication());
        }
        let host = state.dsh.as_ref().ok_or_else(GatewayError::unavailable)?;
        #[cfg(feature = "node-core")]
        if state.host.is_some() {
            if let ApiRequest::HostCatalog { host_refs, .. } = &request {
                if host_refs.is_empty()
                    || (host_refs.iter().any(|id| id == DSH_HOST_REF)
                        && host_refs.iter().any(|id| id != DSH_HOST_REF))
                {
                    return Err(GatewayError::new(
                        ErrorCode::InvalidRequest,
                        "Select one host for its workspace catalog",
                    ));
                }
            }
        }
        if let Some(response) = host.host_request(peer, &request).await? {
            #[cfg(feature = "node-core")]
            let response = {
                let mut response = response;
                if let ApiResponse::HostDescribe(described) = &mut response
                    && state.host.is_some()
                    && let Some(core) = &state.core
                    && let Ok(published) = core
                        .call(
                            link.requester.clone(),
                            link.selected.clone(),
                            ApiRequest::HostDescribe,
                            link.windows.clone(),
                        )
                        .await
                    && let Reply::Ok(ApiResponse::HostDescribe(other)) =
                        decode::<Reply<ApiResponse>>(&published.bytes)?
                {
                    described.hosts.extend(other.hosts);
                }
                response
            };
            return encode(&Reply::Ok(response), MAX_RESPONSE_BYTES).map(EncodedReply::plain);
        }
    }
    if matches!(
        request,
        ApiRequest::HostRead { .. } | ApiRequest::HostAdmit { .. }
    ) {
        return Err(GatewayError::new(
            ErrorCode::UnsupportedCapability,
            "Host does not provide native presentation and admission",
        ));
    }
    if let ApiRequest::DshSession { request } = request {
        let peer = link.conn.remote_id();
        if !state.allowed_peers.contains(&peer) {
            return Err(GatewayError::authentication());
        }
        let host = state.dsh.as_ref().ok_or_else(GatewayError::unavailable)?;
        let body = host.request(peer, request).await?;
        return encode(
            &Reply::Ok(ApiResponse::DshSession(body)),
            MAX_RESPONSE_BYTES,
        )
        .map(EncodedReply::plain);
    }
    #[cfg(feature = "node-core")]
    if let Some(core) = &state.core {
        return core
            .call(
                link.requester.clone(),
                link.selected.clone(),
                request,
                link.windows.clone(),
            )
            .await;
    }
    let _ = state;
    Err(GatewayError::unavailable())
}

async fn send_message(send: &mut SendStream, body: &[u8]) -> Result<(), GatewayError> {
    write_frame(send, body).await?;
    send.finish().map_err(|_| GatewayError::disconnected())
}

fn close(conn: &Connection) {
    conn.close(LINK_CLOSED, b"gateway link closed");
}

pub(crate) async fn deadline<T>(
    duration: Duration,
    operation: impl Future<Output = Result<T, GatewayError>>,
) -> Result<T, GatewayError> {
    timeout(duration, operation)
        .await
        .map_err(|_| GatewayError::timeout())?
}
