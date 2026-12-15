//! Optional early cancellation. Only the executor may acknowledge a durable
//! refusal. A pending request has no A2A Task to mark as canceled.

use super::{MAX_SAFE_INTEGER, respond, selected};
use crate::valid_request_id;
use serde_json::{Value, json};
use std::io;

pub const URI: &str =
    "https://github.com/Rovewire/Rovewire/blob/main/docs/interop-a2a-mcp.md#early-cancellation-v1";
pub const METHOD: &str = "rovewire.CancelBeforeAcceptance";

/// The executor's decision under the same serialization boundary as admission.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Decision {
    /// The matching cancellation is durable, including on an identical retry.
    Recorded,
    AlreadyAccepted,
    Conflict,
    InvalidDeadline,
    MembershipDenied,
}

/// The host selects the authenticated requester and verifies membership at
/// the executor. A transport error leaves the outcome unconfirmed.
pub trait ScopedCancellation {
    fn cancel_before_acceptance(&self, request_id: &str, deadline: u64) -> io::Result<Decision>;
}

/// Handle only this extension. The host must explicitly route cancellation
/// requests here and pass the A2A-Extensions value from the current request.
pub fn reply(
    source: &impl ScopedCancellation,
    version: &str,
    extensions: &str,
    message: &Value,
) -> Option<Value> {
    respond(version, message, |method, params| {
        if method != METHOD || !selected(extensions, URI) {
            return Err((-32601, "Method not found"));
        }
        let Some(request_id) = params["requestId"].as_str().filter(|s| valid_request_id(s)) else {
            return Err((-32602, "Invalid request ID"));
        };
        // The executor evaluates its clock and any prior decision atomically.
        let Some(deadline) = params["acceptanceDeadline"]
            .as_u64()
            .filter(|n| (1..=MAX_SAFE_INTEGER).contains(n))
        else {
            return Err((-32602, "invalid_deadline"));
        };
        if params.as_object().is_none_or(|obj| obj.len() != 2) {
            return Err((-32602, "Invalid CancelBeforeAcceptance parameters"));
        }
        match source.cancel_before_acceptance(request_id, deadline) {
            Ok(Decision::Recorded) => Ok(json!({
                "requestId": request_id,
                "acceptanceDeadline": deadline,
                "receiptState": "cancelled_before_acceptance",
            })),
            Ok(Decision::AlreadyAccepted) => Err((-32002, "task_already_accepted")),
            Ok(Decision::Conflict) => Err((-32002, "request_conflict")),
            Ok(Decision::InvalidDeadline) => Err((-32602, "invalid_deadline")),
            Ok(Decision::MembershipDenied) => Err((-32010, "membership_denied")),
            Err(_) => Err((-32603, "cancellation_unconfirmed")),
        }
    })
}
