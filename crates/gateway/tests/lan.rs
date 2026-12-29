//! Exercise the desktop child through the same two pipes as its owner.
use std::process::Stdio;
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use iroh::endpoint::{NetReportConfig, PortmapperConfig, QuicTransportConfig, presets};
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdout, Command};
use tokio::time::timeout;

const BIN: &str = env!("CARGO_BIN_EXE_rovewire-gateway");
const LOOPBACK: &str = "127.0.0.1";
const DEADLINE: Duration = Duration::from_secs(30);
const MAX_FRAME: usize = 24 * 1024 * 1024;

struct Peer {
    child: Child,
    output: BufReader<ChildStdout>,
    id: String,
    port: u16,
}

impl Peer {
    async fn start(host: &str) -> Self {
        let key = SecretKey::generate();
        let mut child = Command::new(BIN)
            .arg("lan")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut peer = Self {
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
            id: key.public().to_string(),
            port: 0,
        };
        peer.command(json!({
            "op":"init", "host":host, "port":0, "secret": STANDARD.encode(key.to_bytes())
        }))
        .await;
        let ready = peer.event().await;
        peer.port = u16::try_from(ready["port"].as_u64().unwrap()).unwrap();
        assert_ne!(peer.port, 0);
        assert_eq!(
            ready,
            json!({"event":"ready","id":peer.id,"port":peer.port})
        );
        assert_eq!(peer.id.len(), 64);
        peer
    }

    async fn command(&mut self, cmd: Value) {
        let mut bytes = serde_json::to_vec(&cmd).unwrap();
        bytes.push(b'\n');
        timeout(
            DEADLINE,
            self.child.stdin.as_mut().unwrap().write_all(&bytes),
        )
        .await
        .expect("blocked owner pipe")
        .unwrap();
    }

    async fn event(&mut self) -> Value {
        let mut line = Vec::new();
        let length = timeout(DEADLINE, self.output.read_until(b'\n', &mut line))
            .await
            .expect("missing child event")
            .unwrap();
        assert_ne!(length, 0, "unexpected child exit");
        serde_json::from_slice(&line).unwrap()
    }

    async fn connect(&mut self, remote: &mut Self, tag: u64) -> (u64, u64) {
        self.command(json!({
            "op":"dial", "tag":tag, "id":remote.id, "ip":LOOPBACK, "port":remote.port
        }))
        .await;
        let opened = self.event().await;
        let a = opened["link"].as_u64().expect("dial failed");
        assert_eq!(
            opened,
            json!({
                "event":"open","link":a,"tag":tag,"id":remote.id,"ip":LOOPBACK
            })
        );
        let incoming = remote.event().await;
        let b = incoming["link"].as_u64().unwrap();
        assert_eq!(
            incoming,
            json!({
                "event":"open","link":b,"id":self.id,"ip":LOOPBACK
            })
        );
        assert!(a > 0 && b > 0);
        (a, b)
    }

    async fn send(&mut self, link: u64, data: &str) {
        self.command(json!({"op":"send","link":link,"data":data}))
            .await;
    }

    async fn message(&mut self, link: u64, data: &str) {
        let got = self.event().await;
        assert_eq!(got["event"], "message");
        assert_eq!(got["link"], link);
        assert!(got["data"].as_str() == Some(data), "payload changed");
    }

    async fn closed(&mut self, link: u64) {
        assert_eq!(self.event().await, json!({"event":"closed","link":link}));
    }

    async fn eof(mut self) {
        self.child.stdin.take();
        let output = timeout(Duration::from_secs(8), self.child.wait_with_output())
            .await
            .expect("child did not exit at EOF")
            .unwrap();
        assert!(output.status.success());
        assert!(output.stderr.is_empty(), "unexpected child diagnostic");
        assert!(
            self.output.fill_buf().await.unwrap().is_empty(),
            "unexpected trailing event"
        );
    }
}

#[tokio::test]
async fn authenticated_links_forward_opaque_text_in_order_and_close_once() {
    let (mut a, mut b) = tokio::join!(Peer::start(LOOPBACK), Peer::start(LOOPBACK));
    let (left, right) = a.connect(&mut b, 7).await;
    // The accepting side can send first. Even host-like JSON remains opaque.
    let hello = r#"{"op":"host.describe","text":"\n🔒"}"#;
    b.send(right, hello).await;
    a.message(left, hello).await;
    for payload in ["", "line one\nline two", "中文", "{\"op\":\"close\"}"] {
        a.send(left, payload).await;
        b.send(right, "reverse").await;
    }
    for payload in ["", "line one\nline two", "中文", "{\"op\":\"close\"}"] {
        b.message(right, payload).await;
        a.message(left, "reverse").await;
    }
    b.send(right, "rejected").await;
    b.command(json!({"op":"close","link":right})).await;
    b.command(json!({"op":"close","link":right})).await;
    a.message(left, "rejected").await;
    tokio::join!(a.closed(left), b.closed(right));
    let (next_right, next_left) = b.connect(&mut a, 8).await;
    assert_ne!(left, next_left);
    assert_ne!(right, next_right);
    a.eof().await;
    b.closed(next_right).await;
    b.eof().await;
}

#[tokio::test]
async fn wrong_identity_fails_and_does_not_publish_an_incoming_link() {
    let (mut a, mut b) = tokio::join!(Peer::start(LOOPBACK), Peer::start(LOOPBACK));
    let wrong = SecretKey::generate().public().to_string();
    a.command(json!({"op":"dial","tag":1,"id":wrong,"ip":LOOPBACK,"port":b.port}))
        .await;
    assert_eq!(a.event().await, json!({"event":"failed","tag":1}));
    let (left, right) = a.connect(&mut b, 2).await;
    a.send(left, "verified").await;
    b.message(right, "verified").await;
    a.child.kill().await.unwrap();
    b.closed(right).await;
    b.eof().await;
}

#[tokio::test]
async fn allow_takes_effect_after_hello_and_is_scoped_to_one_link_and_direction() {
    let (mut a, mut b) = tokio::join!(Peer::start(LOOPBACK), Peer::start(LOOPBACK));
    let (left, right) = a.connect(&mut b, 11).await;
    let hello = "é".repeat(2048);
    a.send(left, &hello).await;
    b.message(right, &hello).await;
    b.command(json!({"op":"allow","link":right})).await;
    // A real reply orders the cross-process test after allow. The reader was
    // already waiting for the next frame when the owner accepted the hello.
    b.send(right, "accepted").await;
    a.message(left, "accepted").await;
    let large = "a".repeat(MAX_FRAME);
    a.send(left, &large).await;
    b.message(right, &large).await;
    let excessive = hello + "!";
    b.send(right, &excessive).await;
    tokio::join!(a.closed(left), b.closed(right));

    let (left, right) = a.connect(&mut b, 12).await;
    a.send(left, &excessive).await;
    tokio::join!(a.closed(left), b.closed(right));
    tokio::join!(a.eof(), b.eof());
}

#[tokio::test]
async fn default_listener_rejects_loopback_and_invalid_destinations() {
    let mut peer = Peer::start("0.0.0.0").await;
    let id = SecretKey::generate().public().to_string();
    for (ip, port) in [
        (LOOPBACK, 1234),
        ("127.0.0.2", 1234),
        ("0.0.0.0", 1234),
        ("192.0.2.10", 1234),
        ("::ffff:192.168.1.12", 1234),
        ("localhost", 1234),
        ("192.168.1.12", 0),
        ("192.168.1.12", 65536),
    ] {
        peer.command(json!({"op":"dial","tag":31,"id":id,"ip":ip,"port":port}))
            .await;
        assert_eq!(peer.event().await, json!({"event":"failed","tag":31}));
    }
    peer.eof().await;
}

#[tokio::test]
async fn qr_is_a_local_row_major_symbol_for_the_requested_utf8_text() {
    use qrcodegen::{QrCode, QrCodeEcc};
    let mut peer = Peer::start(LOOPBACK).await;
    let text = "rovewire:pair/电脑-1?test=1";
    peer.command(json!({"op":"qr","tag":41,"text":text})).await;
    let qr = peer.event().await;
    assert_eq!(qr["event"], "qr");
    assert_eq!(qr["tag"], 41);
    assert_eq!(qr.as_object().unwrap().len(), 3);
    let expected = QrCode::encode_text(text, QrCodeEcc::Medium).unwrap();
    let rows = qr["rows"].as_array().unwrap();
    assert_eq!(rows.len(), expected.size() as usize);
    for (y, row) in rows.iter().enumerate() {
        let row = row.as_str().unwrap();
        assert_eq!(row.len(), rows.len());
        for (x, module) in row.bytes().enumerate() {
            assert!(matches!(module, b'0' | b'1'));
            assert_eq!(module == b'1', expected.get_module(x as i32, y as i32));
        }
    }
    peer.command(json!({"op":"qr","tag":42,"text":"x".repeat(7090)}))
        .await;
    assert_eq!(peer.event().await, json!({"event":"failed","tag":42}));
    peer.command(json!({"op":"qr","tag":43,"text":text})).await;
    peer.child.stdin.take();
    let last = peer.event().await;
    assert_eq!(last["tag"], 43);
    assert_eq!(last["rows"], qr["rows"]);
    peer.eof().await;
}

#[tokio::test]
async fn invalid_init_does_not_expose_input_or_enter_the_host_cli() {
    for (host, secret) in [
        (LOOPBACK, STANDARD.encode([0u8; 31])),
        (LOOPBACK, STANDARD.encode([0u8; 33])),
        ("127.0.0.2", STANDARD.encode([0u8; 32])),
        ("::", STANDARD.encode([0u8; 32])),
    ] {
        let mut child = Command::new(BIN)
            .arg("lan")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = json!({"op":"init","secret":secret,"host":host,"port":0});
        child
            .stdin
            .take()
            .unwrap()
            .write_all(format!("{input}\n").as_bytes())
            .await
            .unwrap();
        let result = timeout(DEADLINE, child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&result.stderr).contains(&secret));
    }
    let result = Command::new(BIN)
        .args(["lan", "--print-identity"])
        .output()
        .await
        .unwrap();
    assert!(!result.status.success());
    assert!(result.stdout.is_empty());
}

async fn raw_endpoint(peer: &Peer) -> (Endpoint, EndpointAddr) {
    let endpoint = Endpoint::builder(presets::Minimal)
        .clear_ip_transports()
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .relay_mode(RelayMode::Disabled)
        .portmapper_config(PortmapperConfig::Disabled)
        .net_report_config(NetReportConfig::minimal())
        .transport_config(
            QuicTransportConfig::builder()
                .stream_receive_window(8192u32.into())
                .receive_window(8192u32.into())
                .build(),
        )
        .bind()
        .await
        .unwrap();
    let addr = EndpointAddr::new(peer.id.parse().unwrap())
        .with_ip_addr((std::net::Ipv4Addr::LOCALHOST, peer.port).into());
    (endpoint, addr)
}

#[tokio::test]
async fn raw_peer_cannot_use_gateway_alpn_or_exceed_granted_receive_limit() {
    let mut peer = Peer::start(LOOPBACK).await;
    let (endpoint, addr) = raw_endpoint(&peer).await;
    assert!(
        timeout(
            DEADLINE,
            endpoint.connect(addr.clone(), b"rovewire/gateway/1")
        )
        .await
        .unwrap()
        .is_err()
    );
    let conn = timeout(DEADLINE, endpoint.connect(addr, b"rovewire/lan/1"))
        .await
        .unwrap()
        .unwrap();
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(&0u32.to_be_bytes()).await.unwrap();
    let open = peer.event().await;
    assert_eq!(open["event"], "open");
    assert_eq!(open["id"], endpoint.id().to_string());
    let link = open["link"].as_u64().unwrap();
    // Start a header before allow; grant must be tested when all four bytes arrive.
    let header = 4097u32.to_be_bytes();
    send.write_all(&header[..2]).await.unwrap();
    peer.command(json!({"op":"allow","link":link})).await;
    peer.send(link, "ok").await;
    let mut ack = [0; 6];
    timeout(DEADLINE, recv.read_exact(&mut ack))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&ack, b"\0\0\0\x02ok");
    send.write_all(&header[2..]).await.unwrap();
    send.write_all(&[b'a'; 4097]).await.unwrap();
    peer.message(link, &"a".repeat(4097)).await;
    // No body follows. A receiver that allocates or waits for it will hang.
    send.write_all(&((MAX_FRAME + 1) as u32).to_be_bytes())
        .await
        .unwrap();
    peer.closed(link).await;
    timeout(DEADLINE, conn.closed()).await.unwrap();
    endpoint.close().await;
    peer.eof().await;
}

#[tokio::test]
async fn closing_link_keeps_the_reader_alive_until_the_peer_drains_the_last_frame() {
    let mut peer = Peer::start(LOOPBACK).await;
    let (endpoint, addr) = raw_endpoint(&peer).await;
    let conn = timeout(DEADLINE, endpoint.connect(addr, b"rovewire/lan/1"))
        .await
        .unwrap()
        .unwrap();
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(&0u32.to_be_bytes()).await.unwrap();
    let link = peer.event().await["link"].as_u64().unwrap();
    peer.send(link, "rejected").await;
    peer.command(json!({"op":"close","link":link})).await;
    let data = timeout(DEADLINE, recv.read_to_end(32))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(data, b"\0\0\0\x08rejected");
    // Receiving FIN proves the writer has drained. The reverse direction must
    // still be usable until the peer has consumed the payload and closed it.
    send.write_all(b"\0\0\0\x05reply").await.unwrap();
    peer.message(link, "reply").await;
    send.finish().unwrap();
    peer.closed(link).await;
    endpoint.close().await;
    peer.eof().await;
}

#[tokio::test]
async fn stalled_writer_does_not_block_replies_or_owner_close() {
    let mut peer = Peer::start(LOOPBACK).await;
    let (endpoint, addr) = raw_endpoint(&peer).await;
    let conn = timeout(DEADLINE, endpoint.connect(addr, b"rovewire/lan/1"))
        .await
        .unwrap()
        .unwrap();
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(&0u32.to_be_bytes()).await.unwrap();
    let link = peer.event().await["link"].as_u64().unwrap();

    // Leave the body unread. The 8 KiB QUIC credit cannot absorb this send.
    let size = 2 * 1024 * 1024;
    peer.send(link, &"a".repeat(size)).await;
    let mut header = [0; 4];
    timeout(DEADLINE, recv.read_exact(&mut header))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(u32::from_be_bytes(header) as usize, size);
    send.write_all(b"\0\0\0\x05reply").await.unwrap();
    peer.message(link, "reply").await;
    peer.command(json!({"op":"close","link":link})).await;
    timeout(Duration::from_secs(8), peer.closed(link))
        .await
        .expect("close waited for the stalled frame");
    endpoint.close().await;
    peer.eof().await;
}
