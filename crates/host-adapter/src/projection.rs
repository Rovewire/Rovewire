use rovewire_core::canonical::sha256_hex;
use rovewire_core::host::{CanonicalEvent, Projection, ToolCallProjection};
use rovewire_core::store::MAX_DETAIL_BYTES;
use rovewire_protocol::session::{AgentAttemptOutcome, HostEventEnvelope};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum NativeEvent {
    Reasoning(String),
    Output(String),
    StepStarted(String),
    StepCompleted(String),
    ToolCall(NativeToolCall),
    Optional {
        name: String,
    },
    Internal {
        name: String,
    },
    Unknown {
        name: String,
        payload: Value,
        required: Option<RequiredContent>,
    },
    Terminal(NativeOutcome),
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum NativeOutcome {
    Completed,
    Failed,
    Cancelled,
    OutcomeUnknown,
}

impl From<NativeOutcome> for AgentAttemptOutcome {
    fn from(outcome: NativeOutcome) -> Self {
        match outcome {
            NativeOutcome::Completed => Self::Completed,
            NativeOutcome::Failed => Self::Failed,
            NativeOutcome::Cancelled => Self::Cancelled,
            NativeOutcome::OutcomeUnknown => Self::OutcomeUnknown,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum RequiredContent {
    Terminal,
    ToolStatus,
    FinalText,
    Authorization,
    Cancellation,
    Receipt,
}

impl RequiredContent {
    fn label(self) -> &'static str {
        match self {
            Self::Terminal => "terminal outcome",
            Self::ToolStatus => "tool status",
            Self::FinalText => "final text",
            Self::Authorization => "authorization outcome",
            Self::Cancellation => "cancellation outcome",
            Self::Receipt => "receipt",
        }
    }

    fn detect(payload: &Value) -> Option<Self> {
        [
            ("outcome", Self::Terminal),
            ("terminal", Self::Terminal),
            ("attempt_outcome", Self::Terminal),
            ("tool_status", Self::ToolStatus),
            ("final_text", Self::FinalText),
            ("final_answer", Self::FinalText),
            ("authorization", Self::Authorization),
            ("authorization_result", Self::Authorization),
            ("cancellation", Self::Cancellation),
            ("cancellation_result", Self::Cancellation),
            ("receipt", Self::Receipt),
        ]
        .into_iter()
        .find_map(|(key, kind)| payload.get(key).map(|_| kind))
        .or_else(|| {
            (payload.get("tool_call_id").is_some() && payload.get("status").is_some())
                .then_some(Self::ToolStatus)
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NativeToolCall {
    pub tool_call_id: String,
    pub step_id: String,
    pub name: String,
    pub operation: Option<String>,
    pub status: ToolStatus,
    pub arguments: Option<Value>,
    pub result: Option<Value>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum ToolStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl ToolStatus {
    fn label(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Detail {
    pub(crate) reference: String,
    pub(crate) content: String,
}

pub(crate) struct Projected {
    pub(crate) event: Projection,
    pub(crate) detail: Option<Detail>,
}

pub(crate) fn project(
    namespace: &str,
    native: NativeEvent,
    incomplete: bool,
) -> Result<Projected, String> {
    let canonical = match native {
        NativeEvent::Reasoning(text) => CanonicalEvent::Reasoning { text },
        NativeEvent::Output(text) => CanonicalEvent::Output { text },
        NativeEvent::StepStarted(step_id) => CanonicalEvent::StepStarted { step_id },
        NativeEvent::StepCompleted(step_id) => CanonicalEvent::StepCompleted { step_id },
        NativeEvent::ToolCall(call) => return tool_call(call),
        NativeEvent::Optional { name } => {
            return Ok(Projected::from(optional(
                namespace,
                format!("{}.v1", safe_label(&name)),
                None,
            )));
        }
        NativeEvent::Internal { .. } => return Ok(Projected::from(Projection::HostOnly)),
        NativeEvent::Unknown {
            name,
            payload,
            required,
        } => {
            if let Some(required) = required.or_else(|| RequiredContent::detect(&payload)) {
                return Err(format!(
                    "{} carries unrecognized {}",
                    safe_label(&name),
                    required.label()
                ));
            }
            return Ok(Projected::from(Projection::HostOnly));
        }
        NativeEvent::Terminal(outcome) => {
            let terminal = if incomplete {
                AgentAttemptOutcome::OutcomeUnknown
            } else {
                outcome.into()
            };
            return Ok(Projected::from(Projection::Terminal(terminal)));
        }
    };
    Ok(Projected::from(Projection::Canonical(canonical)))
}

impl From<Projection> for Projected {
    fn from(event: Projection) -> Self {
        Self {
            event,
            detail: None,
        }
    }
}

fn tool_call(call: NativeToolCall) -> Result<Projected, String> {
    if call.name.trim().is_empty() || call.tool_call_id.is_empty() || call.step_id.is_empty() {
        return Err("tool call lacks its name, call ID or Step ID".into());
    }
    let name = safe_label(&call.name);
    let status = call.status.label();
    let detail = if call.arguments.is_some() || call.result.is_some() {
        let content = json!({"arguments": call.arguments, "result": call.result}).to_string();
        if content.len() > MAX_DETAIL_BYTES {
            return Err(format!("tool detail for {name} exceeds the byte limit"));
        }
        Some(Detail {
            reference: format!("sha256/{}", sha256_hex(content.as_bytes())),
            content,
        })
    } else {
        None
    };
    let event = CanonicalEvent::ToolCall(ToolCallProjection {
        tool_call_id: call.tool_call_id,
        name: call.name,
        operation: call.operation,
        status: status.into(),
        summary: Value::String(format!("Tool call {name}: {status}")),
        detail_ref: detail.as_ref().map(|detail| detail.reference.clone()),
        step_id: Some(call.step_id),
    });
    Ok(Projected {
        event: Projection::Canonical(event),
        detail,
    })
}

pub(crate) fn gap_event(reason: &str) -> Projection {
    optional(
        "rovewire",
        "adaptation_gap.v1".into(),
        Some(Value::String(reason.into())),
    )
}

fn optional(host: &str, event: String, summary: Option<Value>) -> Projection {
    Projection::OptionalHost(HostEventEnvelope {
        host: host.into(),
        event,
        summary,
        detail_ref: None,
        optional: true,
        render_hint: None,
    })
}

pub(crate) fn safe_label(value: &str) -> String {
    value
        .chars()
        .take(80)
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect()
}
