//! Blocking loopback bridge from the Gateway to a local Pi adapter.
//!
//! The executor runs on a dedicated thread, so this client uses
//! `std::net::TcpStream` rather than the async `DshHost` client. One request
//! per connection, 4-byte big-endian length prefix, UTF-8 JSON body, bounded at
//! 256 KiB outbound and 8 MiB inbound. The adapter credential, address and
//! frame bounds are validated before any connection is attempted.

use std::collections::HashMap;
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rovewire_core::CoreError;
use rovewire_core::canonical::sha256_hex;
use rovewire_core::executor::Executor;
use rovewire_core::host::AttemptContext;
use rovewire_host_adapter::{HostAdapter, NativeEntry, NativeEvent, NativeHost};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::pi_host::PiHostSettings;
use crate::{ErrorCode, GatewayError};

pub(crate) const MAX_LOCAL_REQUEST_BYTES: usize = 256 * 1024;
pub(crate) const MAX_LOCAL_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const RPC_TIMEOUT: Duration = Duration::from_secs(10);
// Match the Pi client's 90 s budget for opening a session, settling a turn (60 s)
// and persisting its native entries before the first response byte.
const SUBMIT_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_IMPORT_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BridgeError {
    pub(crate) code: String,
    pub(crate) message: String,
}

impl BridgeError {
    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    pub(crate) fn gateway(&self) -> GatewayError {
        let code = match self.code.as_str() {
            "invalid_request" => ErrorCode::InvalidRequest,
            "authentication" => ErrorCode::Authentication,
            "grant_denied" => ErrorCode::GrantDenied,
            "not_found" => ErrorCode::NotFound,
            "conflict" => ErrorCode::Conflict,
            "session_busy" => ErrorCode::SessionBusy,
            "stale_cursor" => ErrorCode::StaleCursor,
            "unsupported_capability" => ErrorCode::UnsupportedCapability,
            "payload_too_large" => ErrorCode::PayloadTooLarge,
            "gateway_unavailable" => ErrorCode::GatewayUnavailable,
            "execution_failed" => ErrorCode::ExecutionFailed,
            "outcome_unknown" => ErrorCode::OutcomeUnknown,
            _ => ErrorCode::GatewayUnavailable,
        };
        GatewayError::new(
            code,
            if self.message.is_empty() {
                self.code.clone()
            } else {
                self.message.clone()
            },
        )
    }

    fn core(&self) -> CoreError {
        match self.code.as_str() {
            "conflict" => CoreError::Conflict,
            "not_found" => CoreError::NotFound,
            "stale_cursor" => CoreError::InvalidCursor,
            "grant_denied" | "authentication" => CoreError::Forbidden,
            "session_busy" => CoreError::SessionBusy,
            "outcome_unknown" | "gateway_unavailable" => CoreError::HostOutcomeUnknown,
            _ => CoreError::HostFailed(if self.message.is_empty() {
                self.code.clone()
            } else {
                self.message.clone()
            }),
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum LocalRequest<'a> {
    Hello,
    HostExchange {
        gateway_composed: bool,
        exchange: &'a Value,
    },
    Describe,
    Catalog,
    Open {
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_id: Option<&'a str>,
        native_session_id: &'a str,
        mode: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        import_after: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_entries: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        window_only: Option<bool>,
    },
    Create {
        workspace_id: &'a str,
        request_id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        profile_json: Option<&'a str>,
    },
    Read {
        session_id: &'a str,
        after_native_position: u64,
        max_entries: u32,
    },
    Submit {
        session_id: &'a str,
        request_id: &'a str,
        prompt: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        profile_json: Option<&'a str>,
        #[serde(skip_serializing_if = "<[rovewire_core::host::AttemptAttachment]>::is_empty")]
        attachments: &'a [rovewire_core::host::AttemptAttachment],
    },
    Detail {
        reference: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        expected_digest: Option<&'a str>,
    },
}

impl LocalRequest<'_> {
    fn response_start_timeout(&self) -> Duration {
        match self {
            Self::Submit { .. } | Self::Open { .. } | Self::Read { .. } => SUBMIT_TIMEOUT,
            Self::HostExchange { exchange, .. } => match exchange["op"].as_str() {
                Some(op) if crate::transport::loads_session(op) => SUBMIT_TIMEOUT,
                // R3 permits a long poll of up to 25 seconds.
                Some("state.wait" | "live.pull") => Duration::from_secs(28),
                _ => RPC_TIMEOUT,
            },
            _ => RPC_TIMEOUT,
        }
    }

    fn read_response_size(&self, stream: &mut TcpStream) -> std::io::Result<usize> {
        let mut header = [0; 4];
        let mut pending = &mut header[..];
        let timeout = self.response_start_timeout();
        if timeout != RPC_TIMEOUT {
            // Only the wait for settlement may be longer. A partial frame is ordinary I/O.
            stream.set_read_timeout(Some(timeout))?;
            let (first, rest) = pending.split_at_mut(1);
            stream.read_exact(first)?;
            pending = rest;
        }
        stream.set_read_timeout(Some(RPC_TIMEOUT))?;
        stream.read_exact(pending)?;
        Ok(u32::from_be_bytes(header) as usize)
    }
}

#[derive(Serialize)]
struct LocalFrame<'a> {
    token: &'a str,
    peer: &'a str,
    revision: u8,
    command: &'a LocalRequest<'a>,
}

#[derive(Deserialize)]
struct LocalReply {
    ok: bool,
    #[serde(default)]
    data: Value,
    #[serde(default)]
    error: Option<LocalError>,
}

#[derive(Deserialize)]
struct LocalError {
    code: String,
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
pub(crate) struct AdapterEntry {
    pub(crate) native_entry_id: String,
    pub(crate) native_position: u64,
    pub(crate) event: Value,
    #[serde(default)]
    pub(crate) detail: Option<AdapterDetail>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct AdapterDetail {
    pub(crate) reference: String,
    pub(crate) content: String,
    #[serde(default)]
    pub(crate) digest: String,
}

#[derive(Deserialize)]
pub(crate) struct DescribeData {
    pub(crate) instance_id: String,
    pub(crate) host_ref: String,
}

#[derive(Deserialize)]
pub(crate) struct CatalogData {
    #[serde(default)]
    pub(crate) workspaces: Vec<CatalogWorkspace>,
    #[serde(default)]
    pub(crate) sessions: Vec<CatalogSession>,
}

#[derive(Deserialize)]
pub(crate) struct CatalogWorkspace {
    pub(crate) workspace_id: String,
    pub(crate) title: String,
}

#[derive(Deserialize)]
pub(crate) struct CatalogSession {
    #[serde(default)]
    pub(crate) owned: bool,
    #[serde(default)]
    pub(crate) host_ref: Option<String>,
    pub(crate) native_session_id: String,
    pub(crate) workspace_id: String,
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) busy: bool,
    #[serde(default)]
    pub(crate) created_at: String,
    #[serde(default)]
    pub(crate) modified_at: String,
    #[serde(default)]
    pub(crate) message_count: u64,
}

#[derive(Deserialize)]
pub(crate) struct OpenData {
    pub(crate) binding_id: String,
    pub(crate) workspace_id: String,
    pub(crate) native_session_id: String,
    #[serde(default)]
    pub(crate) native_head: Option<String>,
    #[serde(default)]
    pub(crate) imported_through: Option<String>,
    #[serde(default)]
    pub(crate) has_more: bool,
    #[serde(default)]
    pub(crate) next_import_after: Option<String>,
    #[serde(default = "default_true")]
    pub(crate) adaptation_complete: bool,
    #[serde(default)]
    pub(crate) gaps: Vec<String>,
    #[serde(default)]
    pub(crate) entries: Vec<AdapterEntry>,
    #[serde(default)]
    pub(crate) state: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
pub(crate) struct ReadData {
    #[serde(default)]
    pub(crate) events: Vec<AdapterEntry>,
}

#[derive(Deserialize)]
pub(crate) struct SubmitData {
    #[serde(default)]
    pub(crate) cursor: u64,
    #[serde(default)]
    pub(crate) events: Vec<AdapterEntry>,
    #[serde(default)]
    pub(crate) outcome: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct DetailData {
    pub(crate) reference: String,
    pub(crate) content: String,
    #[serde(default)]
    pub(crate) digest: String,
}

#[derive(Clone)]
pub(crate) struct PiBridge {
    address: SocketAddr,
    token: String,
}

fn valid_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit())
}

impl PiBridge {
    pub(crate) fn new(address: SocketAddr, token: String) -> Result<Self, GatewayError> {
        if address.port() == 0
            || !address.ip().is_loopback()
            || !valid_token(&token)
            || address.ip().to_string().contains('%')
        {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "invalid Pi adapter address or credential",
            ));
        }
        Ok(Self { address, token })
    }

    /// Send one framed request and decode the typed local reply.
    fn request(&self, peer: &str, request: &LocalRequest<'_>) -> Result<Value, BridgeError> {
        let frame = serde_json::to_vec(&LocalFrame {
            token: &self.token,
            peer,
            revision: 3,
            command: request,
        })
        .map_err(|_| BridgeError::invalid("request could not be encoded"))?;
        if frame.len() > MAX_LOCAL_REQUEST_BYTES {
            return Err(BridgeError::new(
                "payload_too_large",
                "local request exceeds the byte limit",
            ));
        }
        let mut stream = TcpStream::connect_timeout(&self.address, CONNECT_TIMEOUT)
            .map_err(|_| BridgeError::new("gateway_unavailable", "Pi adapter is unreachable"))?;
        stream
            .set_write_timeout(Some(RPC_TIMEOUT))
            .map_err(|_| BridgeError::new("gateway_unavailable", "Pi adapter timeout setup"))?;
        let length = u32::try_from(frame.len())
            .map_err(|_| BridgeError::invalid("local request is too large"))?;
        stream
            .write_all(&length.to_be_bytes())
            .and_then(|_| stream.write_all(&frame))
            .and_then(|_| stream.flush())
            .map_err(|_| BridgeError::new("gateway_unavailable", "Pi adapter write failed"))?;

        let size = request
            .read_response_size(&mut stream)
            .map_err(|_| BridgeError::new("gateway_unavailable", "Pi adapter read failed"))?;
        if size == 0 || size > MAX_LOCAL_RESPONSE_BYTES {
            return Err(BridgeError::new(
                "payload_too_large",
                "Pi adapter reply exceeds the byte limit",
            ));
        }
        let mut body = vec![0; size];
        stream
            .read_exact(&mut body)
            .map_err(|_| BridgeError::new("gateway_unavailable", "Pi adapter read failed"))?;
        if !rovewire_protocol::exchange::strict_json(&body) {
            return Err(BridgeError::invalid("invalid adapter frame"));
        }
        let reply: LocalReply = serde_json::from_slice(&body)
            .map_err(|_| BridgeError::invalid("Pi adapter reply is not valid JSON"))?;
        if reply.ok {
            return Ok(reply.data);
        }
        let error = reply.error.unwrap_or(LocalError {
            code: "gateway_unavailable".into(),
            message: "Pi adapter reported an error".into(),
        });
        Err(BridgeError::new(error.code, error.message))
    }

    pub(crate) fn probe(&self, peer: &str) -> Result<(), GatewayError> {
        if self
            .request(peer, &LocalRequest::Hello)
            .map_err(|_| GatewayError::unavailable())?
            != serde_json::json!({"capability":"host_session_v1_r3","method":"host_exchange","revision":3})
        {
            return Err(GatewayError::unavailable());
        }
        Ok(())
    }
    pub(crate) fn exchange(&self, peer: &str, exchange: &Value) -> Result<Value, GatewayError> {
        self.request(
            peer,
            &LocalRequest::HostExchange {
                exchange,
                gateway_composed: true,
            },
        )
        .map_err(|e| e.gateway())
    }

    pub(crate) fn describe(&self, peer: &str) -> Result<DescribeData, BridgeError> {
        decode(self.request(peer, &LocalRequest::Describe)?)
    }

    pub(crate) fn catalog(&self, peer: &str) -> Result<CatalogData, BridgeError> {
        decode(self.request(peer, &LocalRequest::Catalog)?)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open(
        &self,
        peer: &str,
        workspace_id: Option<&str>,
        native_session_id: &str,
        mode: &str,
        import_after: Option<&str>,
        max_entries: Option<u32>,
        window_only: bool,
    ) -> Result<OpenData, BridgeError> {
        decode(self.request(
            peer,
            &LocalRequest::Open {
                workspace_id,
                native_session_id,
                mode,
                import_after,
                max_entries,
                window_only: window_only.then_some(true),
            },
        )?)
    }

    pub(crate) fn create(
        &self,
        peer: &str,
        workspace_id: &str,
        request_id: &str,
        profile_json: Option<&str>,
    ) -> Result<OpenData, BridgeError> {
        decode(self.request(
            peer,
            &LocalRequest::Create {
                workspace_id,
                request_id,
                profile_json,
            },
        )?)
    }

    pub(crate) fn read(
        &self,
        peer: &str,
        session_id: &str,
        after_native_position: u64,
        max_entries: u32,
    ) -> Result<ReadData, BridgeError> {
        decode(self.request(
            peer,
            &LocalRequest::Read {
                session_id,
                after_native_position,
                max_entries,
            },
        )?)
    }

    pub(crate) fn submit(
        &self,
        peer: &str,
        session_id: &str,
        request_id: &str,
        prompt: &str,
        attachments: &[rovewire_core::host::AttemptAttachment],
    ) -> Result<SubmitData, BridgeError> {
        let request = LocalRequest::Submit {
            session_id,
            request_id,
            prompt,
            profile_json: None,
            attachments,
        };
        decode(self.request(peer, &request)?)
    }

    /// Fetch one authorized tool detail and let the caller verify its digest.
    pub(crate) fn detail(
        &self,
        peer: &str,
        reference: &str,
        expected_digest: Option<&str>,
    ) -> Result<DetailData, BridgeError> {
        decode(self.request(
            peer,
            &LocalRequest::Detail {
                reference,
                expected_digest,
            },
        )?)
    }
}

fn decode<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, BridgeError> {
    serde_json::from_value(value)
        .map_err(|_| BridgeError::invalid("Pi adapter reply has an unexpected shape"))
}

#[derive(Clone)]
pub struct HostRuntime(Arc<Inner>, Vec<HostRuntime>);

struct Inner {
    managed: bool,
    jobs: Arc<()>,
    requests: Arc<tokio::sync::Mutex<()>>,
    settings: Arc<PiHostSettings>,
    bridge: PiBridge,
    sessions: Arc<Mutex<HashMap<String, AdapterBinding>>>,
    host_ref: Mutex<Option<String>>,
    outbox: PathBuf,
}

#[derive(Clone)]
pub(crate) struct AdapterBinding {
    pub(crate) adapter_session: String,
    pub(crate) requester: String,
}

impl HostRuntime {
    /// Read the adapter credential once and validate the loopback target.
    pub fn new(settings: Arc<PiHostSettings>) -> Result<Self, GatewayError> {
        Self::attach(settings, false)
    }

    pub(crate) fn attach(
        settings: Arc<PiHostSettings>,
        managed: bool,
    ) -> Result<Self, GatewayError> {
        let token = std::fs::read_to_string(settings.token_file()).map_err(|_| {
            GatewayError::new(ErrorCode::InvalidRequest, "Pi host token unreadable")
        })?;
        let token = token.trim().to_owned();
        let bridge = PiBridge::new(settings.address(), token)?;
        let outbox = if managed {
            settings
                .data_dir()
                .join(format!("outbox-{}.sqlite", settings.instance_id()))
        } else {
            settings.data_dir().join("rovewire-outbox.sqlite")
        };
        Ok(Self(
            Arc::new(Inner {
                managed,
                settings,
                jobs: Arc::new(()),
                requests: Arc::default(),
                bridge,
                sessions: Arc::default(),
                host_ref: Mutex::new(None),
                outbox,
            }),
            Vec::new(),
        ))
    }

    // Additive grants replace the authorization snapshot, not the instance.
    // Keep in-flight binding updates and job pins visible to the new snapshot.
    pub(crate) fn with_grants(&self, settings: Arc<PiHostSettings>) -> Result<Self, GatewayError> {
        if !self.managed() || self.settings().instance_id() != settings.instance_id() {
            return Err(GatewayError::unavailable());
        }
        let mut next = Self::attach(settings, true)?;
        let inner = Arc::get_mut(&mut next.0).ok_or_else(GatewayError::unavailable)?;
        inner.sessions = self.0.sessions.clone();
        inner.jobs = self.0.jobs.clone();
        inner.requests = self.0.requests.clone();
        Ok(next)
    }

    pub fn group(settings: &[Arc<PiHostSettings>]) -> Result<Option<Self>, GatewayError> {
        let Some((first, rest)) = settings.split_first() else {
            return Ok(None);
        };
        let mut root = Self::new(first.clone())?;
        root.1 = rest
            .iter()
            .cloned()
            .map(Self::new)
            .collect::<Result<_, _>>()?;
        Ok(Some(root))
    }

    pub(crate) fn instances(&self) -> impl Iterator<Item = &Self> {
        std::iter::once(self).chain(self.1.iter())
    }

    pub(crate) fn select(&self, reference: &str) -> Result<&Self, GatewayError> {
        self.instances()
            .find(|h| h.expected_ref() == reference)
            .ok_or_else(|| GatewayError::new(ErrorCode::NotFound, "unknown Pi installation"))
    }

    // Serialize native catalog, open and create calls per installation, including
    // the Core commit. Other installations and member checks stay independent.
    pub(crate) async fn reserve_request(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.0.requests.clone().lock_owned().await
    }

    pub(crate) fn pin_job(&self) -> Arc<()> {
        self.0.jobs.clone()
    }
    pub(crate) fn has_jobs(&self) -> bool {
        Arc::strong_count(&self.0.jobs) > 1
    }
    pub(crate) fn managed(&self) -> bool {
        self.0.managed
    }
    pub(crate) fn expected_ref(&self) -> String {
        format!(
            "pi-rovewire:{}",
            &sha256_hex(self.settings().instance_id().as_bytes())[..24]
        )
    }

    pub fn settings(&self) -> &PiHostSettings {
        &self.0.settings
    }

    pub(crate) fn bridge(&self) -> &PiBridge {
        &self.0.bridge
    }

    /// Stable adapter-issued host identity, learned once per Gateway lifetime.
    pub(crate) fn host_ref(&self, peer: &str) -> Result<String, BridgeError> {
        if let Some(host_ref) = self.0.host_ref.lock().expect("host ref lock").clone() {
            return Ok(host_ref);
        }
        let describe = self.0.bridge.describe(peer)?;
        if !valid_host_ref(&describe.host_ref)
            || describe.instance_id != self.settings().instance_id()
            || describe.host_ref != self.expected_ref()
        {
            return Err(BridgeError::invalid(
                "adapter returned an unusable host_ref",
            ));
        }
        *self.0.host_ref.lock().expect("host ref lock") = Some(describe.host_ref.clone());
        Ok(describe.host_ref)
    }

    pub(crate) fn remember_binding(
        &self,
        session_id: &str,
        requester: &str,
        adapter_session: &str,
    ) {
        self.0.sessions.lock().expect("host session lock").insert(
            session_id.to_owned(),
            AdapterBinding {
                adapter_session: adapter_session.to_owned(),
                requester: requester.to_owned(),
            },
        );
    }

    pub(crate) fn adapter_binding(&self, session_id: &str) -> Option<AdapterBinding> {
        self.0
            .sessions
            .lock()
            .expect("host session lock")
            .get(session_id)
            .cloned()
    }

    /// Executor that drives the existing host-adapter outbox per Attempt.
    pub fn executor(&self) -> Box<dyn Executor> {
        Box::new(HostSessionExecutor {
            runtime: self.clone(),
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct HotExecutor(pub Arc<Mutex<Option<HostRuntime>>>);
impl Executor for HotExecutor {
    fn execute(
        &mut self,
        context: &AttemptContext,
        delivery: &mut rovewire_core::executor::DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError> {
        let rt = self
            .0
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| CoreError::HostFailed("host offline".into()))?;
        rt.executor().execute(context, delivery)
    }
}
struct HostSessionExecutor {
    runtime: HostRuntime,
}

impl Executor for HostSessionExecutor {
    fn execute(
        &mut self,
        context: &AttemptContext,
        delivery: &mut rovewire_core::executor::DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError> {
        let (runtime, binding) = self
            .runtime
            .instances()
            .find_map(|rt| rt.adapter_binding(&context.session_id).map(|b| (rt, b)))
            .ok_or_else(|| CoreError::HostFailed("host session has no adapter binding".into()))?;
        if binding.requester.is_empty() {
            return Err(CoreError::HostFailed(
                "host session has no requester".into(),
            ));
        }
        let host = PiNativeHost::new(
            runtime.0.bridge.clone(),
            binding.requester,
            binding.adapter_session,
        );
        let mut adapter = HostAdapter::open(
            &runtime.0.outbox,
            &namespace(runtime.0.settings.instance_id()),
            host,
        )?;
        adapter.execute(context, delivery)
    }
}

fn namespace(instance_id: &str) -> String {
    let label: String = instance_id
        .chars()
        .take(80)
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if label.is_empty() || label == "rovewire" {
        "pi-host".into()
    } else {
        label
    }
}

fn valid_host_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && !value.contains('/')
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
}

/// One Attempt's native source over the blocking bridge. Native positions are
/// absolute for the adapter session lifetime; the bridge seeds the outbox with
/// the position preceding this Attempt's first entry.
pub(crate) struct PiNativeHost {
    bridge: PiBridge,
    peer: String,
    adapter_session: String,
    start_base: Option<u64>,
    buffered: VecDeque<AdapterEntry>,
}

impl PiNativeHost {
    fn new(bridge: PiBridge, peer: String, adapter_session: String) -> Self {
        Self {
            bridge,
            peer,
            adapter_session,
            start_base: None,
            buffered: VecDeque::new(),
        }
    }

    /// A tool call may arrive with its payload behind the authorized detail
    /// path. Fetch it once, verify the adapter's digest, and merge the
    /// arguments/result into the semantic event.
    fn enrich(&self, entry: &mut AdapterEntry) -> Result<(), CoreError> {
        let Some(object) = entry.event.as_object_mut() else {
            return Ok(());
        };
        if object.get("type").and_then(Value::as_str) != Some("tool_call")
            || object.contains_key("arguments")
            || object.contains_key("result")
        {
            return Ok(());
        }
        let Some(reference) = object
            .get("detail_ref")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return Ok(());
        };
        let (reference, content) = match entry.detail.take() {
            Some(detail) => {
                verify_detail(&detail.reference, &detail.content, &detail.digest)?;
                (detail.reference, detail.content)
            }
            None => {
                let detail = self
                    .bridge
                    .detail(&self.peer, &reference, None)
                    .map_err(|error| error.core())?;
                verify_detail(&detail.reference, &detail.content, &detail.digest)?;
                (detail.reference, detail.content)
            }
        };
        let parsed: Value = serde_json::from_str(&content).map_err(|_| CoreError::Integrity)?;
        let Some(map) = parsed.as_object() else {
            return Err(CoreError::Integrity);
        };
        if let Some(arguments) = map.get("arguments") {
            object.insert("arguments".into(), arguments.clone());
        }
        if let Some(result) = map.get("result") {
            object.insert("result".into(), result.clone());
        }
        object.insert("detail_ref".into(), Value::String(reference));
        Ok(())
    }
}

impl NativeHost for PiNativeHost {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError> {
        let data = self
            .bridge
            .submit(
                &self.peer,
                &self.adapter_session,
                &context.attempt_id,
                &context.prompt,
                &context.attachments,
            )
            .map_err(|error| error.core())?;
        let mut entries = data.events;
        entries.sort_by_key(|entry| entry.native_position);
        let base = entries
            .first()
            .map(|entry| entry.native_position.saturating_sub(1))
            .unwrap_or(data.cursor);
        // The adapter reports the terminal outcome beside the fresh events.
        // Translate it into the driver's terminal projection at the next
        // absolute position; it is the adapter's own settlement evidence.
        if let Some(outcome) = data.outcome {
            let position = entries
                .last()
                .map(|entry| entry.native_position.saturating_add(1))
                .unwrap_or(base.saturating_add(1));
            entries.push(AdapterEntry {
                native_entry_id: format!("{}:terminal", context.attempt_id),
                native_position: position,
                event: json!({"type": "terminal", "outcome": outcome}),
                detail: None,
            });
        }
        self.start_base = Some(base);
        self.buffered = entries.into();
        Ok(())
    }

    fn start_position(&self, _context: &AttemptContext) -> Result<Option<u64>, CoreError> {
        Ok(self.start_base)
    }

    fn next(&mut self, _attempt_id: &str, position: u64) -> Result<Option<NativeEntry>, CoreError> {
        let target = position.checked_add(1).ok_or(CoreError::Integrity)?;
        loop {
            if let Some(index) = self
                .buffered
                .iter()
                .position(|entry| entry.native_position == target)
            {
                let mut entry = self.buffered.remove(index).ok_or(CoreError::Integrity)?;
                self.enrich(&mut entry)?;
                return Ok(Some(translate(entry, target)?));
            }
            while self
                .buffered
                .front()
                .is_some_and(|entry| entry.native_position < target)
            {
                self.buffered.pop_front();
            }
            if let Some(entry) = self.buffered.front()
                && entry.native_position > target
            {
                return Err(CoreError::HostFailed(format!(
                    "native log is missing position {target}"
                )));
            }
            let page = self
                .bridge
                .read(&self.peer, &self.adapter_session, position, 64)
                .map_err(|error| error.core())?;
            if page.events.is_empty() {
                return Ok(None);
            }
            for entry in page.events {
                if entry.native_position > position
                    && !self
                        .buffered
                        .iter()
                        .any(|buffered| buffered.native_position == entry.native_position)
                {
                    self.buffered.push_back(entry);
                }
            }
        }
    }
}

fn verify_detail(reference: &str, content: &str, digest: &str) -> Result<(), CoreError> {
    let computed = sha256_hex(content.as_bytes());
    if reference != format!("sha256/{computed}") {
        return Err(CoreError::Integrity);
    }
    if !digest.is_empty() && digest != computed {
        return Err(CoreError::Integrity);
    }
    Ok(())
}

fn translate(entry: AdapterEntry, position: u64) -> Result<NativeEntry, CoreError> {
    if entry.native_entry_id.is_empty() {
        return Err(CoreError::Integrity);
    }
    let event = NativeEvent::from_adapter(&entry.event).ok_or_else(|| {
        CoreError::AdaptationGap(format!(
            "native entry {} is not a recognized event",
            entry.native_entry_id
        ))
    })?;
    Ok(NativeEntry { position, event })
}

/// Bound used when one import page is assembled by a Gateway handler.
pub(crate) fn import_page_within_bounds(entries: &[AdapterEntry]) -> Result<usize, GatewayError> {
    let mut bytes = 0usize;
    for (index, entry) in entries.iter().enumerate() {
        bytes = bytes.saturating_add(entry.event.to_string().len());
        bytes = bytes.saturating_add(entry.native_entry_id.len());
        if bytes > MAX_IMPORT_BYTES {
            return Ok(index);
        }
        if index + 1 == 64 {
            return Ok(index + 1);
        }
    }
    Ok(entries.len())
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use super::*;

    #[test]
    fn session_loading_and_submission_have_extended_deadlines() {
        let submit = LocalRequest::Submit {
            session_id: "session",
            request_id: "request",
            prompt: "prompt",
            attachments: &[],
            profile_json: None,
        };
        assert_eq!(submit.response_start_timeout(), Duration::from_secs(90));
        assert_eq!(LocalRequest::Catalog.response_start_timeout(), RPC_TIMEOUT);
        let read = LocalRequest::Read {
            session_id: "s",
            after_native_position: 0,
            max_entries: 128,
        };
        assert_eq!(read.response_start_timeout(), SUBMIT_TIMEOUT);
    }

    #[test]
    fn local_host_deadline_covers_cold_start_and_protocol_long_polls() {
        let deadline = |op: &str| {
            LocalRequest::HostExchange {
                gateway_composed: true,
                exchange: &serde_json::json!({"op":op}),
            }
            .response_start_timeout()
        };
        for op in [
            "session.create",
            "session.bind",
            "session.resume",
            "session.fork_latest",
            "model.select",
            "permission.select",
            "mode.select",
            "reasoning.select",
            "session.rename",
            "message.submit",
            "queue.update",
            "command.invoke",
            "context.compact",
        ] {
            assert_eq!(deadline(op), SUBMIT_TIMEOUT, "{op}");
        }
        for op in ["live.pull", "state.wait"] {
            assert!(deadline(op) > Duration::from_secs(25));
        }
        for op in [
            "host.describe",
            "interaction.respond",
            "attempt.cancel",
            "model.list",
        ] {
            assert_eq!(deadline(op), RPC_TIMEOUT);
        }
    }

    #[test]
    fn reply_framing_restores_the_ordinary_read_timeout() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut adapter, _) = listener.accept().unwrap();
        let submit = LocalRequest::Submit {
            session_id: "session",
            request_id: "request",
            prompt: "prompt",
            attachments: &[],
            profile_json: None,
        };
        adapter.write_all(&0x010203_u32.to_be_bytes()).unwrap();
        assert_eq!(submit.read_response_size(&mut client).unwrap(), 0x010203);
        assert_eq!(client.read_timeout().unwrap(), Some(RPC_TIMEOUT));
    }
}
