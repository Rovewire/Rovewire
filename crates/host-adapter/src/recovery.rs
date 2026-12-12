//! Reference conversions only. The caller supplies a freshly authorized, exclusive native snapshot.
//! A codec has no transport, filesystem access or permission to choose a different target.
use rovewire_protocol::exchange::{Exchange, id};
use serde_json::{Value, json};
use std::collections::HashSet;

type Result<T> = std::result::Result<T, &'static str>;

pub struct Snapshot<'a> {
    pub binding: &'a str,
    pub session: &'a str,
    pub head: &'a str,
    pub grant: &'a str,
    /// Complete oldest-first turns for Codex, eligible user checkpoints for Claude.
    pub entries: &'a [Entry<'a>],
    pub complete: bool,
}

pub struct Entry<'a> {
    pub handle: &'a str,
    pub revision: &'a str,
    pub native: &'a str,
}

#[derive(Clone, Copy)]
pub enum Dialect<'a> {
    Codex141 { thread: &'a str },
    Codex177 { thread: &'a str },
    Claude304,
    Claude346,
}

pub enum Conversion<'a> {
    Preview(Value),
    Native(Pending<'a>),
}

pub struct Pending<'a> {
    input: Value,
    dialect: Dialect<'a>,
    retained: &'a [Entry<'a>],
    request: &'a str,
    preview: bool,
}

pub fn prepare<'a>(
    x: &'a Exchange,
    state: &Snapshot<'a>,
    dialect: Dialect<'a>,
) -> Result<Conversion<'a>> {
    x.validate()?;
    let thread = match dialect {
        Dialect::Codex141 { thread } | Dialect::Codex177 { thread } => Some(thread),
        _ => None,
    };
    let (op, kind) = if thread.is_some() {
        ("history.revert", "turn")
    } else {
        ("workspace.restore", "message")
    };
    if x.op != op
        || x.requires.iter().any(|k| k != op)
        || !x.extensions.is_empty()
        || !x.accept_loss.is_empty()
    {
        return Err("unsupported_semantics");
    }
    if state.grant != op {
        return Err("grant_denied");
    }
    if x.target != json!({"session_id":state.session,"binding_id":state.binding}) {
        return Err("stale_binding");
    }
    if !id(state.head) || x.if_match != json!({"head":state.head}) {
        return Err("stale_revision");
    }
    let mut handles = HashSet::new();
    let mut ids = HashSet::new();
    if !state.complete
        || thread.is_some_and(|t| !id(t))
        || state.entries.iter().any(|e| {
            !id(e.handle)
                || !id(e.native)
                || !id(e.revision)
                || !handles.insert(e.handle)
                || !ids.insert(e.native)
        })
    {
        return Err("adaptation_incomplete");
    }
    let a = &x.body["anchor"];
    let index = state
        .entries
        .iter()
        .position(|e| a["ref"] == e.handle)
        .ok_or("stale_revision")?;
    let e = &state.entries[index];
    if a["revision"] != e.revision {
        return Err("stale_revision");
    }
    if *a != json!({"kind":kind,"boundary":"before","ref":e.handle,"revision":e.revision}) {
        return Err("unsupported_semantics");
    }
    let preview = x.body["preview"] == true;
    let request = x.request_id.as_str();
    let input = if let Some(thread) = thread {
        let count =
            u32::try_from(state.entries.len() - index).map_err(|_| "unsupported_semantics")?;
        if preview {
            return Ok(Conversion::Preview(
                json!({"impact":{"turns_removed":count.to_string(),"files_changed":"0"}}),
            ));
        }
        if matches!(dialect, Dialect::Codex141 { .. }) {
            json!({"id":request,"method":"thread/rollback","params":{"threadId":thread,"numTurns":count}})
        } else {
            json!({"id":request,"method":"thread/revert","params":{"threadId":thread,"beforeTurnId":e.native}})
        }
    } else {
        json!({"type":"control_request","request_id":request,"request":{"subtype":"rewind_files",
            "user_message_id":e.native,"dry_run":preview}})
    };
    Ok(Conversion::Native(Pending {
        input,
        dialect,
        retained: &state.entries[..index],
        request,
        preview,
    }))
}

impl Pending<'_> {
    pub fn input(&self) -> &Value {
        &self.input
    }

    /// The 177 caller must supply the fully rehydrated thread/turns/list ids in chronological order.
    pub fn finish(self, reply: &Value, reloaded: Option<&[&str]>) -> Result<Value> {
        let error = if self.preview {
            "adaptation_incomplete"
        } else {
            "outcome_unknown"
        };
        let receipt = json!({"receipt_id":self.request,"state":"completed"});
        match self.dialect {
            Dialect::Codex141 { thread } | Dialect::Codex177 { thread } => {
                let t = &reply["result"]["thread"];
                if reply["id"] != self.request || reply.get("error").is_some() || t["id"] != thread
                {
                    return Err(error);
                }
                let turns = t["turns"].as_array().ok_or(error)?;
                let expected = self.retained.iter().map(|e| e.native);
                let valid = if matches!(self.dialect, Dialect::Codex141 { .. }) {
                    turns
                        .iter()
                        .map(|v| v["id"].as_str())
                        .eq(expected.map(Some))
                } else {
                    turns.is_empty() && reloaded.ok_or(error)?.iter().copied().eq(expected)
                };
                if !valid {
                    return Err(error);
                }
                Ok(json!({"receipt":receipt,"requires_snapshot":true}))
            }
            Dialect::Claude304 | Dialect::Claude346 => {
                let r = &reply["response"];
                let v = &r["response"];
                if reply["type"] != "control_response"
                    || r["request_id"] != self.request
                    || r["subtype"] != "success"
                    || r.get("error").is_some()
                    || !v["canRewind"].is_boolean()
                    || v.get("error").is_some()
                    || !self.preview && v["canRewind"] != true
                {
                    return Err(error);
                }
                let mut impact = json!({"available":v["canRewind"]});
                if let Some(files) = v.get("filesChanged") {
                    let files = files.as_array().ok_or(error)?;
                    if files.iter().any(|p| !p.is_string()) {
                        return Err(error);
                    }
                    impact["file_count"] = json!(files.len().to_string());
                }
                for (native, k) in [
                    ("insertions", "insertions"),
                    ("deletions", "deletions"),
                    ("skippedLinks", "skipped_links"),
                ] {
                    if let Some(n) = v.get(native) {
                        impact[k] = json!(n.as_u64().ok_or(error)?.to_string());
                    }
                }
                if self.preview {
                    Ok(json!({"impact":impact}))
                } else {
                    Ok(json!({"receipt":receipt,"impact":impact}))
                }
            }
        }
    }
}
