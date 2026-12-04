use std::{collections::HashMap, time::Duration};

use rovewire_gateway::{
    ApiRequest, ApiResponse, DSH_SESSION_V1, DirectMode, DshHost, DshSessionRequest, EndpointId,
    ErrorCode, Gateway, GatewayConfig, HelloOffer, RelayMode, SecretKey,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn config(secret: SecretKey, allowed: impl IntoIterator<Item = EndpointId>) -> GatewayConfig {
    GatewayConfig {
        secret_key: Some(secret),
        allowed_peers: allowed.into_iter().collect(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind("127.0.0.1:0".parse().unwrap()),
        deadline: Duration::from_secs(5),
    }
}

#[tokio::test]
async fn dsh_directory_and_existing_session_access_use_device_trust_not_creation_grants() {
    let server_key = SecretKey::generate();
    let client_key = SecretKey::generate();
    let unknown_key = SecretKey::generate();
    let client_id = client_key.public();
    let token = "a".repeat(64);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = DshHost::new(
        listener.local_addr().unwrap(),
        token.clone(),
        HashMap::from([("granted".into(), vec![client_id])]),
    )
    .unwrap();

    let adapter = tokio::spawn(async move {
        for expected in ["catalog", "read", "submit", "create"] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let size = socket.read_u32().await.unwrap() as usize;
            let mut body = vec![0; size];
            socket.read_exact(&mut body).await.unwrap();
            assert_eq!(socket.read(&mut [0; 1]).await.unwrap(), 0);
            let input: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(input["token"], token);
            assert_eq!(input["peer"], client_id.to_string());
            assert_eq!(input["request"]["op"], expected);
            let data = match expected {
                "catalog" => {
                    json!({ "workspaces": [{"id":"granted"}, {"id":"old"}], "sessions": [{"id":"pc-session","workspace_id":"old"}] })
                }
                "read" => {
                    assert_eq!(input["request"]["session_id"], "pc-session");
                    json!({"events": []})
                }
                "submit" => {
                    assert_eq!(input["request"]["session_id"], "pc-session");
                    json!({"accepted": true})
                }
                _ => json!({"session_id": "new-pc-session"}),
            };
            let bytes = serde_json::to_vec(&json!({"status":"ok","body":data})).unwrap();
            socket.write_u32(bytes.len() as u32).await.unwrap();
            socket.write_all(&bytes).await.unwrap();
        }
    });

    let server = Gateway::bind(config(server_key.clone(), [client_id]))
        .await
        .unwrap()
        .with_dsh_host(host)
        .unwrap();
    let client = Gateway::bind(config(client_key, [server_key.public()]))
        .await
        .unwrap();
    let unknown = Gateway::bind(config(unknown_key, [server_key.public()]))
        .await
        .unwrap();
    let mut offer = HelloOffer::default();
    offer.required.push(DSH_SESSION_V1.into());
    let server_handle = server.attach();
    let peer_task = tokio::spawn(async move { server_handle.accept().await });
    let peer = client
        .attach()
        .dial_with_offer(server.attach().addr(), offer.clone())
        .await
        .unwrap();
    peer_task.await.unwrap().unwrap();

    let call = |request| peer.call(ApiRequest::DshSession { request });
    let ApiResponse::DshSession(catalog) = call(DshSessionRequest::Catalog).await.unwrap() else {
        panic!("catalog reply")
    };
    assert_eq!(catalog["workspaces"][0]["can_create"], true);
    assert_eq!(catalog["workspaces"][1]["can_create"], false);
    assert_eq!(catalog["sessions"][0]["id"], "pc-session");
    assert!(
        call(DshSessionRequest::Read {
            session_id: "pc-session".into(),
            after: None
        })
        .await
        .is_ok()
    );
    assert!(
        call(DshSessionRequest::Submit {
            session_id: "pc-session".into(),
            request_id: "id".into(),
            prompt: "test".into()
        })
        .await
        .is_ok()
    );
    let create = |workspace: &str| DshSessionRequest::Create {
        workspace_id: workspace.into(),
        request_id: "create".into(),
    };
    assert_eq!(
        call(create("old")).await.unwrap_err().code,
        ErrorCode::GrantDenied
    );
    assert!(call(create("granted")).await.is_ok());
    adapter.await.unwrap();

    let server_handle = server.attach();
    let reject_task = tokio::spawn(async move { server_handle.accept().await });
    let result = unknown
        .attach()
        .dial_with_offer(server.attach().addr(), offer)
        .await;
    assert!(matches!(result, Err(error) if error.code == ErrorCode::Authentication));
    assert!(
        matches!(reject_task.await.unwrap(), Err(error) if error.code == ErrorCode::Authentication)
    );
    unknown.dispose().await.unwrap();
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}
