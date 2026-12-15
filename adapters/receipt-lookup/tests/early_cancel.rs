use rovewire_receipt_adapter::a2a::{
    self,
    early_cancel::{self, Decision, ScopedCancellation},
};
use serde_json::{Value, json};
use std::cell::Cell;
use std::io;

const DEADLINE: u64 = 1_900_000_000;

#[derive(Default)]
struct Executor {
    calls: Cell<usize>,
    decision: Option<Decision>,
}

impl ScopedCancellation for Executor {
    fn cancel_before_acceptance(&self, id: &str, deadline: u64) -> io::Result<Decision> {
        assert_eq!(id, "action.1");
        assert_eq!(deadline, DEADLINE);
        self.calls.set(self.calls.get() + 1);
        self.decision.ok_or_else(|| io::Error::other("lost reply"))
    }
}

fn request() -> Value {
    json!({
        "jsonrpc": "2.0", "id": 1, "method": "rovewire.CancelBeforeAcceptance",
        "params": { "requestId": "action.1", "acceptanceDeadline": DEADLINE },
    })
}

fn call(executor: &Executor, request: &Value) -> Value {
    early_cancel::reply(executor, "1.0", early_cancel::URI, request).unwrap()
}

#[test]
fn notifications_invalid_envelopes_and_other_methods_have_no_effect() {
    let executor = Executor::default();
    let mut notification = request();
    notification.as_object_mut().unwrap().remove("id");
    assert!(early_cancel::reply(&executor, "1.0", early_cancel::URI, &notification).is_none());
    for field in ["id", "jsonrpc", "method"] {
        let mut invalid = request();
        invalid[field] = Value::Null;
        let reply = call(&executor, &invalid);
        assert_eq!(reply["id"], Value::Null);
        assert_eq!(reply["error"]["code"], -32600);
    }
    let mut get = request();
    get["method"] = json!("CancelTask");
    assert_eq!(call(&executor, &get)["error"]["code"], -32601);
    assert_eq!(executor.calls.get(), 0);
}

#[test]
fn activation_is_per_request_and_distinct_from_read_access() {
    let executor = Executor {
        decision: Some(Decision::Recorded),
        ..Executor::default()
    };
    let send = |version, extensions: &str| {
        early_cancel::reply(&executor, version, extensions, &request()).unwrap()
    };
    assert_eq!(send("0.3", early_cancel::URI)["error"]["code"], -32009);
    let active = format!("{},\t{} ", a2a::REQUEST_LOOKUP_URI, early_cancel::URI);
    assert_eq!(
        send("1.0", &active),
        json!({
            "jsonrpc": "2.0", "id": 1,
            "result": {
                "requestId": "action.1", "acceptanceDeadline": DEADLINE,
                "receiptState": "cancelled_before_acceptance",
            }
        })
    );
    for inactive in [
        "",
        a2a::REQUEST_LOOKUP_URI,
        &format!("{}0", early_cancel::URI),
    ] {
        assert_eq!(send("1.0", inactive)["error"]["code"], -32601);
    }
    assert_eq!(executor.calls.get(), 1);
}

#[test]
fn malformed_deadlines_and_caller_selected_scope_never_reach_the_executor() {
    let executor = Executor::default();
    for deadline in [
        Value::Null,
        json!(-1),
        json!(0),
        json!(1.5),
        json!("1900000000"),
        json!(9_007_199_254_740_992_u64),
    ] {
        let mut invalid = request();
        invalid["params"]["acceptanceDeadline"] = deadline;
        assert_eq!(call(&executor, &invalid)["error"]["code"], -32602);
    }
    for params in [
        json!({"requestId":"action.1"}),
        json!({"requestId":"bad id","acceptanceDeadline":DEADLINE}),
        json!({"requestId":"action.1","acceptanceDeadline":DEADLINE,"peer":"other"}),
        json!({"requestId":"action.1","acceptanceDeadline":DEADLINE,"membershipEnd":DEADLINE}),
    ] {
        let mut invalid = request();
        invalid["params"] = params;
        assert_eq!(call(&executor, &invalid)["error"]["code"], -32602);
    }
    assert_eq!(executor.calls.get(), 0);
}

#[test]
fn refusal_and_lost_replies_never_claim_cancellation() {
    for (decision, code, reason) in [
        (Some(Decision::Conflict), -32002, "request_conflict"),
        (
            Some(Decision::AlreadyAccepted),
            -32002,
            "task_already_accepted",
        ),
        (Some(Decision::InvalidDeadline), -32602, "invalid_deadline"),
        (
            Some(Decision::MembershipDenied),
            -32010,
            "membership_denied",
        ),
        (None, -32603, "cancellation_unconfirmed"),
    ] {
        let executor = Executor {
            decision,
            ..Executor::default()
        };
        assert_eq!(
            call(&executor, &request()),
            json!({
                "jsonrpc": "2.0", "id": 1, "error": { "code": code, "message": reason },
            })
        );
        assert_eq!(executor.calls.get(), 1);
    }
}
