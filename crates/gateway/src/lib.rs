//! Bidirectional Iroh transport and the R1-A Native API.

mod api;
mod attachments;
#[cfg(feature = "node-core")]
mod connector;
#[cfg(feature = "node-core")]
pub mod host_registry;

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
    AgentTaskReceipt, ApiRequest, ApiResponse, AttemptView, CoreAction, CoreResult, ErrorCode,
    GatewayError, HelloOffer, Lookup, PullBatch, SessionRecord, Snapshot, TaskView, TurnOutcome,
};
pub(crate) use api::{
    HostAccessMode, HostBindResponse, HostCatalog, HostCatalogBinding, HostCatalogSession,
    HostCreated, HostImportWindow, HostWorkspaceAccess,
};
#[cfg(feature = "node-core")]
pub use core_service::CoreConfig;
pub use dsh::DshHost;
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
#[cfg(feature = "node-core")]
pub use transport::{CoreClient, HostControl};
pub use transport::{DirectMode, Gateway, GatewayConfig, GatewayHandle, Peer};
pub use wire::ALPN;
