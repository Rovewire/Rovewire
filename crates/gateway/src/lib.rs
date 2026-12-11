//! Bidirectional Iroh transport and the R1-A Native API.

mod api;
mod attachments;
pub use attachments::{AttachmentRef, HOST_ATTACHMENTS_V1};
pub mod bridge;
#[cfg(feature = "node-core")]
mod core_service;
mod dsh;
#[cfg(feature = "node-core")]
mod host_bridge;
#[cfg(feature = "node-core")]
mod ingress;
pub mod lifecycle;
mod pi_host;
mod process;
mod transport;
mod wire;

pub use api::{
    AgentTaskReceipt, ApiRequest, ApiResponse, AttemptView, ErrorCode, GatewayError,
    HOST_NATIVE_SESSION_V1, HOST_SESSION_V1, HelloOffer, HostAccessMode, HostAdmission,
    HostBindResponse, HostCancelResponse, HostCatalog, HostCatalogBinding, HostCatalogSession,
    HostCreated, HostDescription, HostDescriptionList, HostImportWindow, HostInputCandidate,
    HostInputKind, HostLiveFrame, HostLiveResponse, HostPresentationSegment, HostReadResponse,
    HostWorkspaceAccess, Lookup, NATIVE_API, PullBatch, SESSION_PULL, SessionRecord, Snapshot,
    TaskView, TurnOutcome,
};
#[cfg(feature = "node-core")]
pub use core_service::CoreConfig;
pub use dsh::{DSH_SESSION_V1, DshHost, DshSessionRequest};
#[cfg(feature = "node-core")]
pub use host_bridge::HostRuntime;
#[cfg(feature = "node-core")]
pub use ingress::{DeliveryIngress, Executor};
pub use iroh::{EndpointAddr, EndpointId, RelayMode, SecretKey};
pub use lifecycle::{
    AdapterRecord, AdapterRegistry, ControlServer, ControlStatus, InstanceLock, LockAcquisition,
    NotifyOutcome, PiStatus, probe_control, read_instance_lock, request_stop,
};
pub use pi_host::{PiHostConfiguration, PiHostSettings, PiHostSupervisor};
pub use process::OwnedGatewayProcess;
pub use transport::{DirectMode, Gateway, GatewayConfig, GatewayHandle, Peer};
pub use wire::ALPN;
