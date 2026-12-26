use super::*;
use crate::transport::{DEFAULT_DEADLINE, stream_isolation::loopback};

#[tokio::test]
async fn tagged_reset_fails_only_its_sequence_but_link_loss_ends_the_relay() {
    timeout(DEFAULT_DEADLINE, async {
        let (_client, _server, conn, remote) = loopback().await;
        let (tx, mut requests) = mpsc::channel(2);
        let (mut stdout, mut output) = tokio::io::duplex(1024);
        let relay =
            tokio::spawn(async move { relay_tagged(&conn, &mut requests, &mut stdout).await });

        let request = async |id: &str| {
            let body = serde_json::to_vec(&json!({
                "method": "file_transfer", "op": "read", "body": {"id": id}
            }))
            .unwrap();
            tx.send(body.clone()).await.unwrap();
            let (send, mut receive) = remote.accept_bi().await.unwrap();
            assert_eq!(read_frame(&mut receive, REQUEST_LIMIT).await.unwrap(), body);
            assert_eq!(receive.read(&mut [0]).await.unwrap(), None);
            send
        };

        let mut first = request("first").await;
        let mut second = request("second").await;
        second.reset(73u32.into()).unwrap();
        let error = read_frame(&mut output, REPLY_LIMIT).await.unwrap();
        assert_eq!(&error[..8], b"00000002");
        assert_eq!(
            &error[8..],
            serde_json::to_vec(&Reply::<ApiResponse>::Error(GatewayError::disconnected())).unwrap()
        );

        let body = serde_json::to_vec(&Reply::Ok(ApiResponse::FileTransfer(
            json!({"id": "first"}),
        )))
        .unwrap();
        write_frame(&mut first, &body).await.unwrap();
        first.finish().unwrap();
        let success = read_frame(&mut output, REPLY_LIMIT).await.unwrap();
        assert_eq!(&success[..8], b"00000001");
        assert_eq!(&success[8..], body);

        // The next stream must carry the new request, never a replay of the reset one.
        let _pending = request("third").await;
        remote.close(0u32.into(), b"link lost");
        assert!(relay.await.unwrap().is_err());
        assert_eq!(output.read(&mut [0]).await.unwrap(), 0);
    })
    .await
    .unwrap();
}
