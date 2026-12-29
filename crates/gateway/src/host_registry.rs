//! Authenticated installations. A reference is an opaque lookup key.
use crate::{EndpointId, ErrorCode, GatewayError, connector::Connection};
use std::{
    collections::BTreeMap,
    ops::Deref,
    sync::{Arc, Mutex},
};

/// Owner-controlled installations. Static R3 host references remain opaque
/// and cannot opt into managed controls by using one of these names.
pub const MANAGED_AGENTS: [&str; 15] = [
    "codex",
    "pi",
    "dsh",
    "claude-code",
    "antigravity",
    "zcode",
    "kimi-code",
    "opencode",
    "copilot",
    "hermes",
    "minimax-code",
    "cline",
    "kilo",
    "qoder",
    "cursor",
];

/// Each call pins its own grant snapshot. Additions keep the same generation,
/// so even callers holding an earlier snapshot count towards a later drain.
#[derive(Clone)]
pub(crate) struct Lease {
    connection: Arc<Connection>,
    generation: Arc<()>,
}

impl Deref for Lease {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.connection
    }
}

impl Lease {
    /// Identify the authorization generation without keeping a draining host busy.
    pub(crate) fn generation(&self) -> std::sync::Weak<()> {
        Arc::downgrade(&self.generation)
    }

    pub(crate) fn same_generation(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.generation, &other.generation)
    }

    pub(crate) fn busy(&self) -> bool {
        Arc::strong_count(&self.generation) > 1
            || matches!(&**self, Connection::Executor(rt) if rt.has_jobs())
    }
}

#[derive(Default)]
pub struct Registry(Mutex<BTreeMap<String, Lease>>);

impl Registry {
    pub(crate) fn register(&self, key: String, connection: Connection) -> Result<(), GatewayError> {
        let mut map = self.0.lock().unwrap();
        if !rovewire_protocol::exchange::id(&key) || map.contains_key(&key) {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "invalid or duplicate installation",
            ));
        }
        map.insert(
            key,
            Lease {
                connection: Arc::new(connection),
                generation: Arc::new(()),
            },
        );
        Ok(())
    }
    // An additive grant update never removes visibility from an existing request.
    pub(crate) fn replace(&self, key: &str, next: Connection) -> Result<(), &'static str> {
        let mut map = self.0.lock().unwrap();
        let current = map.get_mut(key).ok_or("disconnected")?;
        current.connection = Arc::new(next);
        Ok(())
    }
    pub(crate) fn take(&self, key: &str) -> Option<Lease> {
        self.0.lock().unwrap().remove(key)
    }
    pub(crate) fn get(&self, key: &str, peer: EndpointId) -> Result<Lease, &'static str> {
        self.0
            .lock()
            .unwrap()
            .get(key)
            .filter(|c| c.visible(peer))
            .cloned()
            .ok_or("grant_denied")
    }
    pub(crate) fn visible(&self, peer: EndpointId) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(move |(_, v)| v.visible(peer))
            .map(|(k, _)| k.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DshHost, SecretKey};
    use std::collections::HashMap;
    #[test]
    fn draining_rejects_new_requests_and_retains_inflight_generation_only() {
        let table = Registry::default();
        let peer = SecretKey::generate().public();
        let other = SecretKey::generate().public();
        let host = |read| {
            Connection::Framed(Arc::new(
                DshHost::new(
                    "127.0.0.1:1000".parse().unwrap(),
                    "a".repeat(64),
                    HashMap::new(),
                )
                .unwrap()
                .scoped(read)
                .managed(HashMap::new()),
            ))
        };
        table.register("a".into(), host(HashMap::new())).unwrap();
        table
            .register("other".into(), host(HashMap::new()))
            .unwrap();
        let old = table.get("a", peer).unwrap();
        assert!(!old.permits(peer, "w", false, false));
        table
            .replace("a", host(HashMap::from([("w".into(), vec![peer])])))
            .unwrap();
        assert!(
            table
                .get("a", peer)
                .unwrap()
                .permits(peer, "w", false, false)
        );
        assert!(!old.permits(peer, "w", false, false));
        let current = table.get("a", peer).unwrap();
        assert!(current.same_generation(&old));
        let draining = table.take("a").unwrap();
        assert!(table.get("a", peer).is_err());
        drop(current);
        assert!(draining.busy());
        assert!(table.get("other", peer).is_ok());
        table.register("a".into(), host(HashMap::new())).unwrap();
        assert!(!table.get("a", peer).unwrap().same_generation(&old));
        drop(old);
        assert!(!draining.busy());
        assert!(table.take("a").is_some());
        table
            .register("b".into(), host(HashMap::from([("w".into(), vec![peer])])))
            .unwrap();
        let next = table.get("b", peer).unwrap();
        assert!(next.permits(peer, "w", false, false));
        assert!(!next.permits(peer, "w", true, false));
        assert!(!next.permits(other, "w", false, false));
        assert!(table.get("a", peer).is_err());
    }
}
