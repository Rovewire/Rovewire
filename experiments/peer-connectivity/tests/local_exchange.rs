use std::process::Command;

#[test]
fn accepting_peer_queries_first_and_both_receive_correlated_replies() {
    let run = Command::new(env!("CARGO_BIN_EXE_peer-connectivity"))
        .output()
        .expect("start connectivity probe");
    assert!(
        run.status.success(),
        "probe failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    let stdout = String::from_utf8(run.stdout).expect("UTF-8 probe output");
    let replies: Vec<_> = stdout.lines().collect();
    assert_eq!(replies.len(), 2);
    let responder = |line: &str, suffix: &str| -> iroh::EndpointId {
        line.strip_prefix("peer=")
            .and_then(|s| s.strip_suffix(suffix))
            .expect("correlated reply")
            .parse()
            .expect("authenticated endpoint ID")
    };
    let first = responder(replies[0], " query=1 capability=fixture.report");
    let second = responder(replies[1], " query=2 capability=fixture.test");
    assert_ne!(first, second);
}
