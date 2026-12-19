#[path = "fixtures/profile.rs"]
mod profile;
use rovewire_protocol::manifest::{enabled, restrict, validate};
use serde_json::json;
#[test]
fn changing_an_installation_name_does_not_grant_capabilities() {
    let mut a = profile::profile("opaque-7", "queue");
    let mut b = profile::profile("another-installation", "queue");
    assert!(validate(&a) && validate(&b));
    for p in [&mut a, &mut b] {
        p["operations"]["message.submit"]["requires"] = json!(["session.bind"]);
        restrict(p, |key| key != "session.bind");
        assert!(!enabled(p, "message.submit"));
    }
    assert_eq!(a["operations"], b["operations"]);
    let c = profile::profile("opaque-7", "start");
    assert!(enabled(&c, "message.submit"));
    assert_ne!(c["operations"], a["operations"]);
    b["operations"]["session.bind"]["requires"] = json!(["message.submit"]);
    assert!(!validate(&b));
}
