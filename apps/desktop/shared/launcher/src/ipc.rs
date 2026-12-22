//! desktop_ipc_v1. A session belongs to one authenticated connection.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{self, Read, Write},
};

pub const PROTOCOL: &str = "desktop_ipc_v1";
pub const MAX_FRAME: usize = 1024 * 1024;
pub const CAPABILITIES: [&str; 9] = [
    "service.ready",
    "browser.open",
    "service.shutdown",
    "discovery.scan",
    "picker.installation",
    "picker.workspace",
    "picker.adapter",
    "adapter.install",
    "adapter.verify",
];

// Deliberately no Debug implementation: hello contains a bearer credential.
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Frame {
    Hello {
        protocol: String,
        token: String,
    },
    HelloAck {
        protocol: String,
        capabilities: Vec<String>,
    },
    Request {
        id: String,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Progress {
        id: String,
        progress: Value,
    },
    Result {
        id: String,
        result: Value,
    },
    Error {
        id: String,
        code: String,
    },
    Cancel {
        id: String,
    },
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

pub fn read_frame(mut source: impl Read) -> io::Result<Frame> {
    let mut header = [0; 4];
    source.read_exact(&mut header)?;
    let len = u32::from_be_bytes(header) as usize;
    if !(1..=MAX_FRAME).contains(&len) {
        return Err(invalid());
    }
    let mut bytes = vec![0; len];
    source.read_exact(&mut bytes)?;
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

pub fn write_frame(mut dest: impl Write, frame: &Frame) -> io::Result<()> {
    let bytes = serde_json::to_vec(frame).map_err(|_| invalid())?;
    if bytes.len() > MAX_FRAME {
        return Err(invalid());
    }
    dest.write_all(&(bytes.len() as u32).to_be_bytes())?;
    dest.write_all(&bytes)?;
    dest.flush()
}

#[derive(PartialEq)]
enum State {
    Active,
    Cancelling,
    Finished,
}

/// The service initiates requests. A cancel is advisory and still needs
/// exactly one result or error. IDs are never reused during a connection.
pub struct Session {
    credential: Option<String>,
    authenticated: bool,
    requests: HashMap<String, State>,
}

impl Session {
    pub fn new() -> io::Result<Self> {
        Ok(Self {
            credential: Some(random_hex()?),
            authenticated: false,
            requests: HashMap::new(),
        })
    }

    pub(crate) fn credential(&self) -> &str {
        self.credential.as_deref().expect("before handshake")
    }

    /// Validate a service frame. Only hello generates an immediate ack.
    pub fn accept(&mut self, frame: &Frame) -> io::Result<Option<Frame>> {
        if !self.authenticated {
            let expected = self
                .credential
                .take()
                .ok_or(io::ErrorKind::PermissionDenied)?;
            if !matches!(frame, Frame::Hello{protocol,token} if protocol==PROTOCOL && *token==expected)
            {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            self.authenticated = true;
            return Ok(Some(Frame::HelloAck {
                protocol: PROTOCOL.into(),
                capabilities: CAPABILITIES.map(String::from).into(),
            }));
        }
        match frame {
            Frame::Request { id, .. }
                if !id.is_empty() && id.len() <= 128 && !self.requests.contains_key(id) =>
            {
                self.requests.insert(id.clone(), State::Active);
            }
            Frame::Cancel { id } if self.requests.get(id) == Some(&State::Active) => {
                self.requests.insert(id.clone(), State::Cancelling);
            }
            _ => return Err(invalid()),
        }
        Ok(None)
    }

    pub(crate) fn finished(&self, id: &str) -> bool {
        self.requests.get(id) == Some(&State::Finished)
    }
    pub fn reply(&mut self, frame: &Frame) -> io::Result<()> {
        match frame {
            Frame::Progress { id, .. } if self.requests.get(id) == Some(&State::Active) => Ok(()),
            Frame::Result { id, .. } | Frame::Error { id, .. } => {
                let state = self.requests.get_mut(id).ok_or_else(invalid)?;
                if *state == State::Finished {
                    return Err(invalid());
                }
                *state = State::Finished;
                Ok(())
            }
            _ => Err(invalid()),
        }
    }
}

pub(crate) fn random_hex() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("OS randomness unavailable"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
