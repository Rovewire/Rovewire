//! Validation of event replay for a single completed project.test attempt.

use serde_json::Value;
use std::io::{Error, ErrorKind};

/// Check the canonical lowercase text representation used by task and attempt identifiers.
pub fn canonical_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// Bind a live observer to the accepted and started events before saving its cursor.
pub fn running_checkpoint(history: &[Value]) -> Result<(&str, i64), Error> {
    let invalid = |reason| Error::new(ErrorKind::InvalidData, reason);
    let [accepted, started] = history else {
        return Err(invalid("expected accepted and started events"));
    };
    let attempt = accepted["attempt"]
        .as_str()
        .filter(|id| canonical_uuid(id))
        .ok_or_else(|| invalid("invalid accepted attempt ID"))?;
    if accepted["kind"] != "accepted"
        || accepted["cursor"].as_i64() != Some(1)
        || started["kind"] != "started"
        || started["cursor"].as_i64() != Some(2)
        || started["attempt"].as_str() != Some(attempt)
    {
        return Err(invalid("inconsistent running history"));
    }
    Ok((attempt, 2))
}

/// Validate the full history before returning events after the saved cursor.
pub fn terminal_event_suffix<'a>(
    history: &'a [Value],
    cursor: i64,
    task: &str,
    exit_code: i32,
) -> Result<&'a [Value], Error> {
    let invalid = |reason| Error::new(ErrorKind::InvalidData, reason);
    if !canonical_uuid(task) {
        return Err(invalid("invalid task ID"));
    }
    let kinds = ["accepted", "started", "exited"];
    if history.len() != kinds.len() {
        return Err(invalid("incomplete terminal history"));
    }
    let attempt = history[0]["attempt"]
        .as_str()
        .ok_or_else(|| invalid("missing attempt ID"))?;
    if !canonical_uuid(attempt) || attempt == task {
        return Err(invalid("invalid attempt ID"));
    }
    for (index, (event, kind)) in history.iter().zip(kinds).enumerate() {
        if event["cursor"].as_i64() != Some(index as i64 + 1)
            || event["attempt"].as_str() != Some(attempt)
            || event["kind"].as_str() != Some(kind)
        {
            return Err(invalid("inconsistent terminal history"));
        }
        if event["reason"].as_str() == Some("cooperative_stop")
            && (kind != "exited" || exit_code != 125)
        {
            return Err(invalid("inconsistent stop evidence"));
        }
    }
    let offset = usize::try_from(cursor).map_err(|_| invalid("negative checkpoint"))?;
    history
        .get(offset..)
        .ok_or_else(|| invalid("checkpoint beyond terminal history"))
}

/// Recover a worker-loss history against the attempt in the bound task record.
/// The recovery sweep can append outcome_unknown before or after the child starts.
pub fn uncertain_event_suffix<'a>(
    history: &'a [Value],
    cursor: i64,
    task: &str,
    attempt: &str,
) -> Result<&'a [Value], Error> {
    let invalid = |reason| Error::new(ErrorKind::InvalidData, reason);
    if !canonical_uuid(task) || !canonical_uuid(attempt) || attempt == task {
        return Err(invalid("invalid uncertain attempt binding"));
    }
    let mut kinds = history
        .iter()
        .map(|event| event["kind"].as_str())
        .peekable();
    if kinds.next() != Some(Some("accepted")) {
        return Err(invalid("missing acceptance"));
    }
    kinds.next_if_eq(&Some("started"));
    kinds.next_if_eq(&Some("outcome_unknown"));
    if kinds.next().is_some() {
        return Err(invalid("unexpected uncertain attempt event"));
    }
    for (index, event) in history.iter().enumerate() {
        if event["cursor"].as_i64() != Some(index as i64 + 1)
            || event["attempt"].as_str() != Some(attempt)
            || event.get("reason").is_some()
        {
            return Err(invalid("inconsistent uncertain attempt history"));
        }
    }
    let offset = usize::try_from(cursor).map_err(|_| invalid("negative checkpoint"))?;
    history
        .get(offset..)
        .ok_or_else(|| invalid("checkpoint beyond uncertain history"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn running_checkpoint_requires_contiguous_events_from_one_attempt() {
        let id = "00000000-0000-0000-0000-000000000001";
        let history = [
            json!({"kind": "accepted", "cursor": 1, "attempt": id}),
            json!({"kind": "started", "cursor": 2, "attempt": id}),
        ];
        assert_eq!(running_checkpoint(&history).unwrap(), (id, 2));
        assert!(running_checkpoint(&history[..1]).is_err());
        for (index, field, value) in [
            (0, "cursor", json!(0)),
            (1, "cursor", json!(3)),
            (0, "kind", json!("started")),
            (1, "kind", json!("exited")),
            (0, "attempt", Value::Null),
            (1, "attempt", json!("00000000-0000-0000-0000-000000000002")),
        ] {
            let mut invalid = history.clone();
            invalid[index][field] = value;
            assert!(running_checkpoint(&invalid).is_err());
        }
    }

    #[test]
    fn uncertain_recovery_validates_the_history_before_slicing_it() {
        let task = "00000000-0000-0000-0000-000000000001";
        let attempt = "00000000-0000-0000-0000-000000000002";
        for kinds in [
            &["accepted"][..],
            &["accepted", "started"],
            &["accepted", "outcome_unknown"],
            &["accepted", "started", "outcome_unknown"],
        ] {
            let mut history: Vec<_> = kinds
                .iter()
                .enumerate()
                .map(|(i, kind)| json!({"kind": kind, "cursor": i + 1, "attempt": attempt}))
                .collect();
            for cursor in 0..=history.len() {
                let suffix =
                    uncertain_event_suffix(&history, cursor as i64, task, attempt).unwrap();
                assert_eq!(suffix, &history[cursor..]);
            }
            let end = history.len() as i64;
            assert!(uncertain_event_suffix(&history, end + 1, task, attempt).is_err());
            history[0]["attempt"] = json!(task);
            assert!(uncertain_event_suffix(&history, end, task, attempt).is_err());
        }
    }

    #[test]
    fn validates_the_prefix_even_when_the_requested_suffix_is_empty() {
        let attempt = "00000000-0000-0000-0000-000000000002";
        let task = "00000000-0000-0000-0000-000000000001";
        let history: Vec<_> = ["accepted", "started", "exited"]
            .iter()
            .enumerate()
            .map(|(i, kind)| json!({"kind": kind, "attempt": attempt, "cursor": i + 1}))
            .collect();
        for offset in 0..=history.len() {
            assert_eq!(
                terminal_event_suffix(&history, offset as i64, task, 0).unwrap(),
                &history[offset..]
            );
        }
        for cursor in [-1, 4] {
            assert!(terminal_event_suffix(&history, cursor, task, 0).is_err());
        }
        assert!(terminal_event_suffix(&history[..2], 2, task, 0).is_err());
        assert!(terminal_event_suffix(&history, 3, "invalid-task", 0).is_err());
        for (field, value) in [
            ("cursor", json!(1)),
            ("cursor", Value::Null),
            ("attempt", json!(task)),
            ("kind", json!("exited")),
        ] {
            let mut broken = history.clone();
            broken[1][field] = value;
            assert!(terminal_event_suffix(&broken, 3, task, 0).is_err());
        }
    }
}
