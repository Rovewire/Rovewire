//! Authenticated installations. A reference is an opaque lookup key.
use crate::{EndpointId, ErrorCode, GatewayError, connector::Connection};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
pub struct Registry(Mutex<BTreeMap<String, Arc<Connection>>>);

impl Registry {
    pub(crate) fn register(&self, key: String, connection: Connection) -> Result<(), GatewayError> {
        let mut map = self.0.lock().unwrap();
        if !rovewire_protocol::exchange::id(&key) || map.contains_key(&key) {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "invalid or duplicate installation",
            ));
        }
        map.insert(key, Arc::new(connection));
        Ok(())
    }
    // An additive grant update never removes visibility from an existing request.
    pub(crate) fn replace(&self, key: &str, next: Connection) -> Result<(), &'static str> {
        let mut map = self.0.lock().unwrap();
        let current = map.get_mut(key).ok_or("disconnected")?;
        *current = Arc::new(next);
        Ok(())
    }
    pub(crate) fn take(&self, key: &str) -> Option<Arc<Connection>> {
        self.0.lock().unwrap().remove(key)
    }
    pub(crate) fn get(&self, key: &str, peer: EndpointId) -> Result<Arc<Connection>, &'static str> {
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
        let old = table.get("a", peer).unwrap();
        let draining = table.take("a").unwrap();
        assert!(table.get("a", peer).is_err());
        assert_eq!(Arc::strong_count(&draining), 2);
        assert!(table.get("other", peer).is_ok());
        drop(old);
        assert_eq!(Arc::strong_count(&draining), 1);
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
