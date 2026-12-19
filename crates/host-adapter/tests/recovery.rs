use rovewire_host_adapter::recovery::{Conversion, Dialect, Entry, Snapshot, prepare};
use rovewire_protocol::exchange::Exchange;
use serde_json::json;

fn request(files: bool, preview: bool) -> Exchange {
    let (op, kind) = if files {
        ("workspace.restore", "message")
    } else {
        ("history.revert", "turn")
    };
    let mut value = json!({"revision":3,"request_id":"5e5572e4-e8b6-480e-87b8-679375e8394f",
        "op":op,"target":{"session_id":"s","binding_id":"b"},"if_match":{"head":"h","profile_epoch":"p"},
        "body":{"anchor":{"kind":kind,"ref":"second","revision":"1","boundary":"before"},"preview":preview}});
    if !files {
        value["body"]["history_only"] = json!(true)
    }
    serde_json::from_value(value).unwrap()
}
fn state(grant: &str) -> Snapshot<'_> {
    Snapshot {
        session: "s",
        binding: "b",
        head: "h",
        complete: true,
        grant,
        entries: &[
            Entry {
                handle: "first",
                revision: "1",
                native: "a",
            },
            Entry {
                handle: "second",
                revision: "1",
                native: "b",
            },
            Entry {
                handle: "third",
                revision: "1",
                native: "c",
            },
        ],
    }
}

#[test]
fn rollback_and_revert_require_exact_history_and_correlated_readback() {
    let mut s = state("history.revert");
    let x = request(false, false);
    for d in [
        Dialect::Codex141 { thread: "T" },
        Dialect::Codex177 { thread: "T" },
    ] {
        let Conversion::Preview(v) = prepare(&request(false, true), &s, d).unwrap() else {
            panic!()
        };
        assert_eq!(v["impact"]["turns_removed"], "2");
        let send = || {
            let Conversion::Native(n) = prepare(&x, &s, d).unwrap() else {
                panic!()
            };
            n
        };
        let mut r = json!({"id":x.request_id,"result":{"thread":{"id":"T","turns":[]}}});
        if matches!(d, Dialect::Codex141 { .. }) {
            assert_eq!(
                send().input()["params"],
                json!({"threadId":"T","numTurns":2})
            );
            assert!(send().finish(&r, None).is_err());
            r["result"]["thread"]["turns"] = json!([{"id":"a"}]);
        } else {
            assert_eq!(
                send().input()["params"],
                json!({"threadId":"T","beforeTurnId":"b"})
            );
            assert!(send().finish(&r, None).is_err());
            assert!(send().finish(&r, Some(&["c"])).is_err());
        }
        assert_eq!(
            send().finish(&r, Some(&["a"])).unwrap()["requires_snapshot"],
            true
        );
        r["id"] = json!("wrong");
        assert!(send().finish(&r, Some(&["a"])).is_err());
        s.complete = false;
        assert!(prepare(&x, &s, d).is_err());
        s.complete = true;
        s.head = "changed";
        assert!(prepare(&x, &s, d).is_err());
        s.head = "h";
        assert!(prepare(&x, &state("workspace.restore"), d).is_err());
    }
}

#[test]
fn file_rewind_is_scoped_and_never_discloses_paths() {
    let s = state("workspace.restore");
    for d in [Dialect::Claude304, Dialect::Claude346] {
        for preview in [true, false] {
            let x = request(true, preview);
            let send = || {
                let Conversion::Native(n) = prepare(&x, &s, d).unwrap() else {
                    panic!()
                };
                n
            };
            assert_eq!(
                send().input()["request"],
                json!({"subtype":"rewind_files","user_message_id":"b","dry_run":preview})
            );
            let mut r = json!({"type":"control_response","response":{"subtype":"success","request_id":x.request_id,
                "response":{"canRewind":true,"filesChanged":["secret"],"insertions":3,"skippedLinks":1}}});
            let out = send().finish(&r, None).unwrap();
            assert_eq!(out.get("receipt").is_none(), preview);
            assert_eq!(out["impact"]["file_count"], "1");
            assert!(!out.to_string().contains("secret"));
            r["response"]["request_id"] = json!("other");
            assert!(send().finish(&r, None).is_err());
            assert!(prepare(&request(false, preview), &s, d).is_err());
        }
    }
}
