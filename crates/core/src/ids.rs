//! Canonical lowercase UUID v4 identifiers and wall-clock helpers.
//!
//! Identifiers come from the `uuid` crate (Apache-2.0/MIT) backed by the OS
//! CSPRNG. They are opaque strings on the wire and in storage, so identifiers
//! minted by the earlier `RandomState`-based generator remain valid data.

use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub fn new_uuid() -> String {
    Uuid::new_v4().hyphenated().to_string()
}

pub fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1)
        .max(1)
}
