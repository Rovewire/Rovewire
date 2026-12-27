//! The only local interface is the owner's pair of JSONL pipes.

use std::io::{self, BufRead, BufWriter, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::num::NonZeroU64;
use std::thread;

use base64::{Engine, engine::general_purpose::STANDARD};
use iroh::SecretKey;
use qrcodegen::{QrCode, QrCodeEcc};
use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, mpsc, oneshot};

use super::MAX_FRAME;

// JSON can escape a single byte as \u00xx. Bound the line before parsing it.
const MAX_LINE: usize = 6 * MAX_FRAME + 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Init<'a> {
    op: &'a str,
    secret: &'a str,
    #[serde(default = "wildcard")]
    host: Ipv4Addr,
    #[serde(default)]
    port: u16,
}

fn wildcard() -> Ipv4Addr {
    Ipv4Addr::UNSPECIFIED
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Command {
    Dial {
        tag: NonZeroU64,
        id: String,
        ip: String,
        port: i64,
    },
    Send {
        link: u64,
        data: String,
    },
    Allow {
        link: u64,
    },
    Close {
        link: u64,
    },
    Qr {
        tag: NonZeroU64,
        text: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub(super) enum Event {
    Ready {
        id: String,
        port: u16,
    },
    Open {
        link: u64,
        id: String,
        ip: Ipv4Addr,
        #[serde(skip_serializing_if = "Option::is_none")]
        tag: Option<NonZeroU64>,
    },
    Failed {
        tag: NonZeroU64,
    },
    Message {
        link: u64,
        data: String,
        // Keep the allocation charged until the pipe has consumed the event.
        #[serde(skip)]
        _bytes: OwnedSemaphorePermit,
    },
    Closed {
        link: u64,
    },
    Qr {
        tag: NonZeroU64,
        rows: Vec<String>,
    },
}

fn read_line(reader: &mut impl BufRead, limit: usize) -> Option<Vec<u8>> {
    let mut line = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_until(b'\n', &mut line)
        .ok()?;
    (line.len() <= limit && line.ends_with(b"\n")).then_some(line)
}

pub(super) fn init() -> Result<(SecretKey, SocketAddrV4), ()> {
    let mut line = read_line(&mut io::stdin().lock(), 1024).ok_or(())?;
    let result = parse_init(&line);
    line.fill(0);
    result
}

fn parse_init(line: &[u8]) -> Result<(SecretKey, SocketAddrV4), ()> {
    let init: Init<'_> = serde_json::from_slice(line).map_err(|_| ())?;
    if init.op != "init" || !matches!(init.host, Ipv4Addr::UNSPECIFIED | Ipv4Addr::LOCALHOST) {
        return Err(());
    }
    let mut bytes = [0; 32];
    let key = match STANDARD.decode_slice(init.secret, &mut bytes) {
        Ok(32) => Ok(SecretKey::from_bytes(&bytes)),
        _ => Err(()),
    };
    bytes.fill(0);
    Ok((key?, SocketAddrV4::new(init.host, init.port)))
}

pub(super) fn commands() -> mpsc::Receiver<Command> {
    let (tx, rx) = mpsc::channel(1);
    // Stdio pipes can block indefinitely. A runtime worker must never wait
    // on the owner, including when shutting down after the other pipe breaks.
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        while let Some(line) = read_line(&mut stdin, MAX_LINE) {
            let Ok(command) = serde_json::from_slice(&line) else {
                break;
            };
            drop(line);
            if tx.blocking_send(command).is_err() {
                break;
            }
        }
    });
    rx
}

pub(super) fn events() -> (mpsc::Sender<Event>, oneshot::Receiver<()>) {
    let (tx, mut rx) = mpsc::channel(64);
    let (done, drained) = oneshot::channel();
    thread::spawn(move || {
        let mut stdout = BufWriter::new(io::stdout().lock());
        while let Some(event) = rx.blocking_recv() {
            if serde_json::to_writer(&mut stdout, &event).is_err()
                || stdout.write_all(b"\n").is_err()
                || stdout.flush().is_err()
            {
                return;
            }
        }
        let _ = done.send(());
    });
    (tx, drained)
}

pub(super) fn qr(tag: NonZeroU64, text: &str) -> Event {
    // Even a version 40 symbol can hold at most 7089 numeric characters.
    if text.len() > 7089 {
        return Event::Failed { tag };
    }
    let Ok(code) = QrCode::encode_text(text, QrCodeEcc::Medium)
        .or_else(|_| QrCode::encode_text(text, QrCodeEcc::Low))
    else {
        return Event::Failed { tag };
    };
    let rows = (0..code.size())
        .map(|y| {
            (0..code.size())
                .map(|x| if code.get_module(x, y) { '1' } else { '0' })
                .collect()
        })
        .collect();
    Event::Qr { tag, rows }
}
