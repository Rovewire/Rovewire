use std::net::{Ipv4Addr, SocketAddr};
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
    ApiRequest::HostExchange(Box::new(serde_json::from_value(json!({"revision":4,"request_id":"16727ac3-1e59-4e99-844b-000000000001","op":"host.describe","target":{},"body":{}})).unwrap()))
}

fn assert_no_runtime(response: rovewire_gateway::ApiResponse) {
    let rovewire_gateway::ApiResponse::HostExchange(data) = response else {
        panic!()
    };
    assert_eq!(data["revision"], 4);
    assert_eq!(data["error"]["code"], "unsupported_capability");
    assert!(data.get("projection").is_none());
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
    assert_eq!(
        dialed.capabilities(),
        ["host_session_v1_r3", "host_session_v1_r4"]
    );
    let (forward, reverse) = tokio::join!(dialed.call(lookup()), accepted.call(lookup()));
    assert_no_runtime(forward.unwrap());
    assert_no_runtime(reverse.unwrap());
    a.dispose().await.unwrap();
    b.dispose().await.unwrap();
    relay.shutdown().await.unwrap();
}

#[cfg(feature = "node-core")]
async fn assert_no_visible_hosts(peer: &rovewire_gateway::Peer) {
    assert_eq!(
        peer.capabilities(),
        ["host_session_v1_r3", "host_session_v1_r4"]
    );
    let rovewire_gateway::ApiResponse::HostExchange(reply) = peer.call(lookup()).await.unwrap()
    else {
        panic!("expected a host exchange reply");
    };
    assert_eq!(reply["result"], json!({"hosts": [], "failures": []}));
    let bind = serde_json::from_value(json!({
        "revision":4, "request_id":"16727ac3-1e59-4e99-844b-000000000002",
        "op":"session.bind", "target":{"host_ref":"dsh:local","workspace_id":"w"},
        "if_match":{"profile_epoch":"p"},
        "body":{"mode":"continue","native_handle":"opaque"}
    }))
    .unwrap();
    assert_eq!(
        peer.exchange(bind).await.unwrap().unwrap_err()["code"],
        "grant_denied"
    );
}

#[cfg(not(feature = "node-core"))]
async fn assert_no_visible_hosts(peer: &rovewire_gateway::Peer) {
    assert_no_runtime(peer.call(lookup()).await.unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gateway_only_child_stays_up_after_detach_then_exits_on_dispose() {
    let key = SecretKey::generate();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("gateway.json");
    std::fs::write(
        &file,
        json!({
            "bind_addr": "127.0.0.1:0",
            "allowed_peers": [key.public()],
        })
        .to_string(),
    )
    .unwrap();
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file)
        .await
        .unwrap();
    let dialer = Gateway::bind(config(key, process.addr().id)).await.unwrap();
    let address = process.addr().clone();
    let attached = dialer.attach().dial(address.clone()).await.unwrap();
    assert_no_visible_hosts(&attached).await;
    attached.detach();
    let attached = dialer.attach().dial(address).await.unwrap();
    assert_no_visible_hosts(&attached).await;
    process.dispose().await.unwrap();
    assert_eq!(
        attached.call(lookup()).await.unwrap_err().code,
        ErrorCode::Disconnected
    );
    dialer.dispose().await.unwrap();
}

#[cfg(feature = "node-core")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_peer_cannot_discover_or_bind_hosts_without_workspace_access() {
    let key = SecretKey::generate();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("gateway.json");
    let token = dir.path().join("token");
    std::fs::write(&token, "a".repeat(64)).unwrap();
    std::fs::write(
        &file,
        json!({
            "bind_addr": "127.0.0.1:0",
            "allowed_peers": [key.public()],
            "database": dir.path().join("core.db"),
            "dsh_host": {
                "address": "127.0.0.1:1", "token_file": token, "creation_grants": {}
            },
            "session_hosts": {
                "another": {
                    "address": "127.0.0.1:2", "token_file": token,
                    "workspaces": {}, "creation_grants": {"w": [key.public()]}
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let process = OwnedGatewayProcess::spawn(env!("CARGO_BIN_EXE_rovewire-gateway"), &file)
        .await
        .unwrap();
    let dialer = Gateway::bind(config(key, process.addr().id)).await.unwrap();
    let peer = dialer.attach().dial(process.addr().clone()).await.unwrap();
    assert_no_visible_hosts(&peer).await;
    process.dispose().await.unwrap();
    dialer.dispose().await.unwrap();
}
