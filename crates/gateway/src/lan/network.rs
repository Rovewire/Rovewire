//! Direct, mutually authenticated IPv4 connections for the desktop LAN child.

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;

use iroh::endpoint::{
    Connection, Incoming, IncomingAddr, NetReportConfig, PortmapperConfig, QuicTransportConfig,
    RecvStream, SendStream, VarInt, presets,
};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, SecretKey, TransportAddr};

const ALPN: &[u8] = b"rovewire/lan/1";

pub(super) async fn bind(key: SecretKey, addr: SocketAddrV4) -> Result<Endpoint, ()> {
    let transport = QuicTransportConfig::builder()
        .max_concurrent_bidi_streams(1u32.into())
        .max_concurrent_uni_streams(0u32.into())
        .datagram_receive_buffer_size(None)
        .stream_receive_window(VarInt::from_u32(512 * 1024))
        .receive_window(VarInt::from_u32(512 * 1024))
        .send_window(512 * 1024)
        .keep_alive_interval(Duration::from_secs(4))
        .max_idle_timeout(Some(VarInt::from_u32(15_000).into()))
        .send_observed_address_reports(false)
        .receive_observed_address_reports(false)
        .build();

    Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .clear_address_lookup()
        .portmapper_config(PortmapperConfig::Disabled)
        .net_report_config(NetReportConfig::minimal())
        .max_tls_tickets(0)
        .transport_config(transport)
        .clear_ip_transports()
        .bind_addr(addr)
        .map_err(|_| ())?
        .bind()
        .await
        .map_err(|_| ())
}

#[derive(Clone, Copy)]
pub(super) struct Network {
    pub loopback: bool,
}

impl Network {
    fn permits(self, ip: Ipv4Addr) -> bool {
        ip.is_private() || ip.is_link_local() || (self.loopback && ip.is_loopback())
    }

    pub fn accepts(self, incoming: &Incoming) -> bool {
        matches!(incoming.remote_addr(), IncomingAddr::Ip(SocketAddr::V4(addr)) if self.permits(*addr.ip()))
    }

    fn path_ip(self, remote: &TransportAddr) -> Option<Ipv4Addr> {
        match remote {
            TransportAddr::Ip(SocketAddr::V4(addr)) if self.permits(*addr.ip()) => Some(*addr.ip()),
            _ => None,
        }
    }

    pub fn target(self, id: &str, ip: &str, port: i64) -> Option<EndpointAddr> {
        let port = u16::try_from(port).ok()?;
        let ip = ip.parse::<Ipv4Addr>().ok()?;
        if port == 0 || !self.permits(ip) || id.len() != 64 {
            return None;
        }
        let peer = id.parse::<EndpointId>().ok()?;
        if peer.to_string() != id {
            return None;
        }
        Some(EndpointAddr::new(peer).with_ip_addr(SocketAddrV4::new(ip, port).into()))
    }

    pub async fn dial(self, endpoint: Endpoint, target: EndpointAddr) -> Option<Session> {
        let id = target.id;
        let conn = endpoint.connect(target, ALPN).await.ok()?;
        if conn.remote_id() != id {
            return None;
        }
        self.stream(conn, true).await
    }

    pub async fn accept(self, incoming: Incoming) -> Option<Session> {
        let conn = incoming.accept().ok()?.await.ok()?;
        self.stream(conn, false).await
    }

    async fn stream(self, conn: Connection, dialer: bool) -> Option<Session> {
        // Only completed handshakes reach this point. Use the actual selected
        // transport address, including when Iroh has a cached path to the ID.
        if conn.alpn() != ALPN {
            return None;
        }
        let ip = {
            let mut paths = conn.paths_stream();
            let path = paths.wait_any(|path| path.is_selected()).await?;
            self.path_ip(path.remote_addr())?
        };
        let (send, recv) = if dialer {
            let (mut send, recv) = conn.open_bi().await.ok()?;
            // QUIC exposes a new stream to its peer only after the first write.
            // Reserve one empty opening frame so either owner can send first.
            send.write_all(&0u32.to_be_bytes()).await.ok()?;
            (send, recv)
        } else {
            let (send, mut recv) = conn.accept_bi().await.ok()?;
            let mut opening = [0; 4];
            recv.read_exact(&mut opening).await.ok()?;
            if opening != [0; 4] {
                return None;
            }
            (send, recv)
        };
        if recv.is_0rtt() {
            return None;
        }
        Some(Session {
            conn,
            send,
            recv,
            ip,
        })
    }

    pub async fn watch_paths(self, conn: &Connection) {
        // A remote may be reachable by more than one route. Fail closed on
        // any new non-LAN path, even if it is not yet selected for traffic.
        conn.paths_stream()
            .wait_any(|path| self.path_ip(path.remote_addr()).is_none())
            .await;
    }
}

pub(super) struct Session {
    pub conn: Connection,
    pub send: SendStream,
    pub recv: RecvStream,
    pub ip: Ipv4Addr,
}
