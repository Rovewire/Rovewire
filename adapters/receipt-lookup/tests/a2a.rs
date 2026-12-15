use rovewire_protocol::report::ReportManifest;
use rovewire_receipt_adapter::a2a::{self, PublishedReport, TaskBinding, TaskLookup};
use rovewire_receipt_adapter::{ScopedLookup, WorkerReply};
use serde_json::{Value, json};
use std::io::{self, Cursor};

const TASK: &str = "f7d1fac3-7e81-41fd-afeb-b47daf02639e";
const ATTEMPT: &str = "4ede65e4-0411-41a4-8bbc-49ce68aeb6a3";
const DIGEST: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const BASE: &str = "https://worker.example/reports/";

struct Store {
    state: &'static str,
    code: Option<i32>,
    target: &'static str,
    manifest: Option<Value>,
    content: &'static [u8],
}

impl Store {
    fn outcome(state: &'static str, code: Option<i32>) -> Self {
        Self {
            state,
            code,
            target: TASK,
            manifest: None,
            content: b"abc",
        }
    }

    fn with_report() -> Self {
        Self {
            manifest: Some(json!({
                "task": TASK, "attempt": ATTEMPT, "exit_code": 0,
                "artifact": {"name":"report.json", "size":3, "sha256":DIGEST}
            })),
            ..Self::outcome("exited", Some(0))
        }
    }

    fn reply(&self) -> Value {
        a2a::reply(self, "1.0", &get_task(), BASE).unwrap()
    }
}

impl ScopedLookup for Store {
    fn lookup(&self, id: &str) -> io::Result<Option<WorkerReply>> {
        assert_eq!(id, "saved-request");
        let mut record = json!({
            "version": 1, "request": id, "task": TASK, "attempt": ATTEMPT,
            "submission_digest": "a".repeat(64), "state": self.state
        });
        let outcome = if let Some(code) = self.code {
            record["exit_code"] = json!(code);
            code.to_string()
        } else {
            self.state.to_owned()
        };
        Ok(Some(WorkerReply {
            expected_digest: "a".repeat(64),
            wire: format!("{TASK} {outcome}"),
            record,
        }))
    }
}

impl TaskLookup for Store {
    fn binding(&self, task_id: &str) -> io::Result<Option<TaskBinding>> {
        assert_ne!(self.target, "never-read");
        Ok((task_id == "server-task").then(|| TaskBinding {
            task_id: task_id.into(),
            context_id: "server-context".into(),
            request_id: "saved-request".into(),
            worker_task: self.target.into(),
        }))
    }

    fn report(&self, task: &TaskBinding) -> io::Result<Option<PublishedReport>> {
        assert_eq!(task.worker_task, TASK);
        assert_eq!(self.state, "exited");
        Ok(self.manifest.as_ref().map(|data| PublishedReport {
            manifest: ReportManifest::decode(&data.to_string()).unwrap(),
            content: Box::new(Cursor::new(self.content)),
        }))
    }
}

fn get_task() -> Value {
    json!({"jsonrpc":"2.0", "id":"rpc", "method":"GetTask", "params":{"id":"server-task"}})
}

#[test]
fn only_the_saved_task_and_context_are_returned() {
    let source = Store::with_report();
    let mut request = get_task();
    request["params"]["contextId"] = json!("untrusted");
    let response = a2a::reply(&source, "1.0", &request, BASE).unwrap();
    let task = &response["result"];
    assert_eq!(task["id"], "server-task");
    assert_eq!(task["contextId"], "server-context");
    assert_eq!(task["metadata"]["rovewire.attemptId"], ATTEMPT);
    assert_eq!(task["status"]["state"], "TASK_STATE_COMPLETED");
    assert_eq!(
        task["artifacts"][0]["parts"][0]["url"],
        format!("{BASE}sha256/{DIGEST}")
    );
    request["params"]["id"] = json!(TASK);
    assert_eq!(
        a2a::reply(&source, "1.0", &request, BASE).unwrap()["error"]["code"],
        -32001
    );
}

#[test]
fn failure_and_signal_exits_remain_distinct_from_cancellation() {
    for code in [17, -9, 125, i32::MIN, i32::MAX] {
        let response = Store::outcome("exited", Some(code)).reply();
        let task = &response["result"];
        assert_eq!(task["status"]["state"], "TASK_STATE_FAILED");
        assert_eq!(task["metadata"]["rovewire.exitCode"], code.to_string());
    }
}

#[test]
fn a_non_exit_never_reads_a_report_or_invents_an_exit_code() {
    for (state, expected) in [
        ("running", "TASK_STATE_WORKING"),
        ("dispatch_denied", "TASK_STATE_REJECTED"),
        ("outcome_unknown", "TASK_STATE_FAILED"),
    ] {
        let response = Store::outcome(state, None).reply();
        let task = &response["result"];
        assert_eq!(task["status"]["state"], expected);
        assert!(task["metadata"].get("rovewire.exitCode").is_none());
        assert!(task.get("artifacts").is_none());
        if state == "outcome_unknown" {
            assert_eq!(task["metadata"]["rovewire.receiptState"], state);
        }
    }
}

#[test]
fn wrong_revision_and_invalid_parameters_stop_before_lookup() {
    let source = Store {
        target: "never-read",
        ..Store::with_report()
    };
    let rejected = |revision, request: &Value| {
        a2a::reply(&source, revision, request, BASE).unwrap()["error"]["code"].clone()
    };
    for revision in ["", "0.3", "1.0.1"] {
        assert_eq!(rejected(revision, &get_task()), -32009);
    }
    let mut request = get_task();
    request["method"] = json!("tasks/get");
    assert_eq!(rejected("1.0", &request), -32009);
    for params in [
        json!({}),
        json!({"id":"server-task", "historyLength":-1}),
        json!({"id":"server-task", "historyLength":2_147_483_648_u64}),
        json!({"id":"server-task","tenant":"other"}),
    ] {
        let mut request = get_task();
        request["params"] = params;
        assert_eq!(rejected("1.0", &request), -32602);
    }
}

#[test]
fn a_stale_mapping_cannot_select_another_native_task() {
    let source = Store {
        target: ATTEMPT,
        ..Store::with_report()
    };
    let response = source.reply();
    assert_eq!(response["error"]["message"], "receipt_malformed");
    assert!(response.get("result").is_none());
}

#[test]
fn the_entire_report_must_match_the_manifest() {
    for content in [b"ab".as_slice(), b"abd", b"abcd"] {
        let response = Store {
            content,
            ..Store::with_report()
        }
        .reply();
        assert_eq!(response["error"]["message"], "artifact_unverified");
        assert!(response.get("result").is_none());
    }
    for (field, value) in [
        ("task", json!(ATTEMPT)),
        ("attempt", json!(TASK)),
        ("exit_code", json!(17)),
    ] {
        let mut source = Store::with_report();
        source.manifest.as_mut().unwrap()[field] = value;
        let response = source.reply();
        assert_eq!(response["error"]["message"], "artifact_unverified");
        assert!(response.get("result").is_none());
    }
}
