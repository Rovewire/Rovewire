//! desktop_ipc_v2. A session belongs to one authenticated connection.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{self, Read, Write},
};

pub const PROTOCOL: &str = "desktop_ipc_v2";
pub const MAX_FRAME: usize = 1024 * 1024;
pub(crate) const REMOVE_ADAPTER: &str = "adapter.remove";
pub const CAPABILITIES: [&str; 8] = [
    "service.ready",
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
    Stop {
        id: String,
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
    removal: bool,
    requests: HashMap<String, State>,
}

impl Session {
    pub fn new() -> io::Result<Self> {
        Self::with_removal(false)
    }

    pub(crate) fn with_removal(removal: bool) -> io::Result<Self> {
        Ok(Self {
            credential: Some(random_hex()?),
            authenticated: false,
            removal,
            requests: HashMap::new(),
        })
    }

    pub(crate) fn supports_worker(&self, method: &str) -> bool {
        self.authenticated
            && (CAPABILITIES[2..].contains(&method) || (self.removal && method == REMOVE_ADAPTER))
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
            let mut capabilities = Vec::from(CAPABILITIES.map(String::from));
            if self.removal {
                capabilities.push(REMOVE_ADAPTER.into());
            }
            return Ok(Some(Frame::HelloAck {
                protocol: PROTOCOL.into(),
                capabilities,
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

pub fn random_hex() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("OS randomness unavailable"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removal_is_optional_and_only_negotiated_after_authentication() {
        let request = Frame::Request {
            id: "1".into(),
            method: REMOVE_ADAPTER.into(),
            params: serde_json::json!({"agent_id":"pi"}),
        };
        let mut unauthorized = Session::with_removal(true).unwrap();
        assert!(unauthorized.accept(&request).is_err());
        assert!(!unauthorized.supports_worker(REMOVE_ADAPTER));
        for enabled in [false, true] {
            let mut session = Session::with_removal(enabled).unwrap();
            assert!(!session.supports_worker(REMOVE_ADAPTER));
            let hello = Frame::Hello {
                protocol: PROTOCOL.into(),
                token: session.credential().into(),
            };
            let Some(Frame::HelloAck { capabilities, .. }) = session.accept(&hello).unwrap() else {
                panic!("missing acknowledgement")
            };
            assert_eq!(capabilities.iter().any(|s| s == REMOVE_ADAPTER), enabled);
            assert_eq!(session.supports_worker(REMOVE_ADAPTER), enabled);
            assert!(session.supports_worker("adapter.verify"));
        }
    }
}
