use super::*;

pub(crate) async fn loopback() -> (Gateway, Gateway, Connection, Connection) {
    async fn bind() -> Gateway {
        Gateway::bind(GatewayConfig {
            direct: DirectMode::Bind(([127, 0, 0, 1], 0).into()),
            relay_mode: RelayMode::Disabled,
            ..GatewayConfig::default()
        })
        .await
        .unwrap()
    }

    let (client, server) = tokio::join!(bind(), bind());
    let endpoint = &server.handle.0.endpoint;
    let (outgoing, incoming) = tokio::join!(
        client.handle.0.endpoint.connect(endpoint.addr(), ALPN),
        async { endpoint.accept().await.unwrap().await.unwrap() }
    );
    (client, server, outgoing.unwrap(), incoming)
}

#[tokio::test]
async fn stopped_reply_preserves_an_in_flight_sibling() {
    timeout(DEFAULT_DEADLINE, async {
        let (_client, server, conn, remote) = loopback().await;
        let request = br#"{"method":"file_transfer","op":"read","body":{}}"#;
        let (mut first, mut cancelled) = conn.open_bi().await.unwrap();
        send_message(&mut first, request).await.unwrap();
        let (send, receive) = remote.accept_bi().await.unwrap();
        let (mut sibling, mut reply) = conn.open_bi().await.unwrap();
        write_frame(&mut sibling, request).await.unwrap();

        // Observe STOP_SENDING before handling the first call. Hold the sibling's
        // FIN until the failed write has been handled.
        cancelled.stop(7u32.into()).unwrap();
        assert_eq!(send.stopped().await.unwrap(), Some(7u32.into()));
        let state = &server.handle.0;
        let peer = server
            .handle
            .serve(remote, vec![CAPABILITY.into()], state.link_slot().unwrap());
        serve_call(peer.0.clone(), state.clone(), send, receive).await;
        assert!(peer.0.conn.close_reason().is_none());

        sibling.finish().unwrap();
        let response: Reply<ApiResponse> =
            read_message(&mut reply, MAX_RESPONSE_BYTES).await.unwrap();
        // A Gateway without a host still returns its normal typed rejection.
        assert_eq!(
            response.into_result().unwrap_err().code,
            ErrorCode::UnsupportedCapability
        );
    })
    .await
    .unwrap();
}
