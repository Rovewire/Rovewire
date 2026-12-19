use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;

use iroh_relay::server::{RelayConfig, Server, ServerConfig};
use rovewire_gateway::{
    ApiRequest, DirectMode, EndpointId, ErrorCode, Gateway, GatewayConfig, OwnedGatewayProcess,
    RelayMode, SecretKey,
};
use serde_json::json;

const DEADLINE: Duration = Duration::from_secs(15);

fn config(key: SecretKey, remote: EndpointId) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [remote].into(),
        direct: DirectMode::Bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
        relay_mode: RelayMode::Disabled,
        deadline: DEADLINE,
    }
}

fn lookup() -> ApiRequest {
    ApiRequest::HostExchange(Box::new(serde_json::from_value(json!({"revision":2,"request_id":"16727ac3-1e59-4e99-844b-000000000001","op":"host.describe","target":{},"body":{}})).unwrap()))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_only_endpoints_negotiate_and_call_both_directions_through_relay() {
    let mut relay_config = ServerConfig::default();
    relay_config.relay = Some(RelayConfig::new((Ipv4Addr::LOCALHOST, 0)));
    let relay = Server::spawn(relay_config).await.unwrap();
    let url: iroh::RelayUrl = format!("http://{}", relay.http_addr().unwrap())
        .parse()
        .unwrap();
    let key_a = SecretKey::generate();
    let key_b = SecretKey::generate();
    let mut a_cfg = config(key_a.clone(), key_b.public());
    let mut b_cfg = config(key_b, key_a.public());
    for cfg in [&mut a_cfg, &mut b_cfg] {
        cfg.direct = DirectMode::Disabled;
        cfg.relay_mode = RelayMode::custom([url.clone()]);
    }
    let a = Gateway::bind(a_cfg).await.unwrap();
    let b = Gateway::bind(b_cfg).await.unwrap();
    let a_handle = a.attach();
    let b_handle = b.attach();
    let (a_online, b_online) = tokio::join!(a_handle.online(), b_handle.online());
    a_online.unwrap();
    b_online.unwrap();
    assert_eq!(a_handle.addr().ip_addrs().count(), 0);
    assert_eq!(b_handle.addr().ip_addrs().count(), 0);
    let (dialed, accepted) = tokio::join!(
        a_handle.dial(b_handle.addr()),
        tokio::time::timeout(DEADLINE, b_handle.accept()),
    );
    let (dialed, accepted) = (dialed.unwrap(), accepted.unwrap().unwrap());
    assert_eq!(dialed.capabilities(), ["host_session_v1_r2"]);
    let (forward, reverse) = tokio::join!(dialed.call(lookup()), accepted.call(lookup()));
    assert_eq!(forward.unwrap_err().code, ErrorCode::UnsupportedCapability);
    assert_eq!(reverse.unwrap_err().code, ErrorCode::UnsupportedCapability);
    a.dispose().await.unwrap();
    b.dispose().await.unwrap();
    relay.shutdown().await.unwrap();
}

struct ConfigFile(PathBuf);

impl Drop for ConfigFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_only_child_stays_up_after_detach_then_exits_on_dispose() {
    let key = SecretKey::generate();
    let file = ConfigFile(
        std::env::current_exe()
            .unwrap()
            .with_file_name(format!("gateway-only-{}.json", key.public())),
    );
    std::fs::write(
        &file.0,
        json!({
            "bind_addr": "127.0.0.1:0",
            "allowed_peers": [key.public()],
        })
        .to_string(),
    )
    .unwrap();
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file.0)
        .await
        .unwrap();
    let dialer = Gateway::bind(config(key, process.addr().id)).await.unwrap();
    let address = process.addr().clone();
    let attached = dialer.attach().dial(address.clone()).await.unwrap();
    assert_eq!(
        attached.call(lookup()).await.unwrap_err().code,
        ErrorCode::UnsupportedCapability
    );
    attached.detach();
    let attached = dialer.attach().dial(address).await.unwrap();
    assert_eq!(
        attached.call(lookup()).await.unwrap_err().code,
        ErrorCode::UnsupportedCapability
    );
    process.dispose().await.unwrap();
    assert_eq!(
        attached.call(lookup()).await.unwrap_err().code,
        ErrorCode::Disconnected
    );
    dialer.dispose().await.unwrap();
}
