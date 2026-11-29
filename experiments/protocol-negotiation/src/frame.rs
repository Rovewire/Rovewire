use crate::{Decision, negotiate};
use serde_json::json;
use std::io::{self, Read, Write};

const MAX_HELLO_BYTES: usize = 16 * 1024;

pub fn exchange(
    reader: impl Read,
    writer: impl Write,
    features: &[&str],
) -> io::Result<()> {
    exchange_decision(reader, writer, features).map(drop)
}

pub fn exchange_decision(
    mut reader: impl Read,
    mut writer: impl Write,
    features: &[&str],
) -> io::Result<Decision> {
    let mut header = [0; 4];
    reader.read_exact(&mut header)?;
    let size = u32::from_be_bytes(header) as usize;
    if size > MAX_HELLO_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "hello too large",
        ));
    }
    let mut payload = vec![0; size];
    reader.read_exact(&mut payload)?;
    // Each input carries exactly one hello and ends before the peer awaits its reply.
    if reader.bytes().next().transpose()?.is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "trailing hello data",
        ));
    }
    let decision = std::str::from_utf8(&payload)
        .ok()
        .and_then(|text| serde_json::from_str(text).ok())
        .map(|hello| negotiate(&hello, features))
        .unwrap_or(Decision::InvalidHello);
    let reply = match &decision {
        Decision::Accepted(names) => json!(["accepted", names]),
        Decision::UnsupportedRevision => json!(["unsupported_revision"]),
        Decision::UnsupportedFeature(name) => json!(["unsupported_feature", name]),
        Decision::InvalidHello => json!(["invalid_hello"]),
    };
    let body = serde_json::to_vec(&reply)?;
    writer.write_all(&(body.len() as u32).to_be_bytes())?;
    writer.write_all(&body)?;
    writer.flush()?;
    Ok(decision)
}
