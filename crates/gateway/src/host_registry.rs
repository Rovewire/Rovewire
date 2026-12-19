//! Authenticated installations. A reference is an opaque lookup key.
use crate::{EndpointId, ErrorCode, GatewayError, connector::Connection};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Registry(BTreeMap<String, Connection>);

impl Registry {
    pub(crate) fn register(
        &mut self,
        key: String,
        connection: Connection,
    ) -> Result<(), GatewayError> {
        if !rovewire_protocol::exchange::id(&key) || self.0.contains_key(&key) {
            return Err(GatewayError::new(
                ErrorCode::InvalidRequest,
                "invalid or duplicate installation",
            ));
        }
        self.0.insert(key, connection);
        Ok(())
    }
    pub fn unregister(&mut self, key: &str) -> bool {
        self.0.remove(key).is_some()
    }
    pub(crate) fn get(&self, key: &str, peer: EndpointId) -> Result<&Connection, &'static str> {
        self.0
            .get(key)
            .filter(|c| c.visible(peer))
            .ok_or("grant_denied")
    }
    pub(crate) fn visible(&self, peer: EndpointId) -> impl Iterator<Item = &str> {
        self.0
            .iter()
            .filter(move |(_, v)| v.visible(peer))
            .map(|(k, _)| k.as_str())
    }
}
