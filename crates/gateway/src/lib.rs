//! Bidirectional Iroh transport and the R1-A Native API.

mod api;
#[cfg(feature = "node-core")]
mod core_service;
mod dsh;
#[cfg(feature = "node-core")]
mod host_bridge;
#[cfg(feature = "node-core")]
mod ingress;
mod pi_host;
mod process;
mod transport;
mod wire;

pub use api::{
    AgentTaskReceipt, ApiRequest, ApiResponse, AttemptView, ErrorCode, GatewayError,
    HOST_SESSION_V1, HelloOffer, HostAccessMode, HostBindResponse, HostCancelResponse, HostCatalog,
    HostCatalogBinding, HostCatalogSession, HostCreated, HostDescription, HostDescriptionList,
    HostImportWindow, HostLiveFrame, HostLiveResponse, HostWorkspaceAccess, Lookup, NATIVE_API,
    PullBatch, SESSION_PULL, SessionRecord, Snapshot, TaskView, TurnOutcome,
};
#[cfg(feature = "node-core")]
pub use core_service::CoreConfig;
pub use dsh::{DSH_SESSION_V1, DshHost, DshSessionRequest};
#[cfg(feature = "node-core")]
pub use host_bridge::HostRuntime;
#[cfg(feature = "node-core")]
pub use ingress::{DeliveryIngress, Executor};
pub use iroh::{EndpointAddr, EndpointId, RelayMode, SecretKey};
pub use pi_host::{PiHostConfiguration, PiHostSettings, PiHostSupervisor};
pub use process::OwnedGatewayProcess;
pub use transport::{DirectMode, Gateway, GatewayConfig, GatewayHandle, Peer};
pub use wire::ALPN;
