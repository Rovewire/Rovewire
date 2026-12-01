use rovewire_core::CoreError;
use rovewire_core::host::{AttemptContext, IngressEvent, Projection};
use rovewire_protocol::session::AgentAttemptOutcome;

use crate::core_service::IngressClient;

/// Executes an admitted Attempt off the Core worker. Implementations with a
/// durable native log use append with their own stable ingress identities.
pub trait Executor: Send {
    fn execute(
        &mut self,
        context: &AttemptContext,
        delivery: &mut DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError>;
}

/// Executor-side ingress scoped to one committed admission.
pub struct DeliveryIngress<'scope, 'client> {
    requester: &'scope str,
    context: &'scope AttemptContext,
    client: &'client IngressClient,
    sequence: u64,
    pub(crate) terminal: Option<AgentAttemptOutcome>,
}

impl<'scope, 'client> DeliveryIngress<'scope, 'client> {
    pub(crate) fn new(
        requester: &'scope str,
        context: &'scope AttemptContext,
        client: &'client IngressClient,
    ) -> Self {
        Self {
            requester,
            context,
            client,
            sequence: 0,
            terminal: None,
        }
    }

    /// Convenience for non-recoverable local executors. Durable adapters call
    /// append instead so the identity survives a runner restart.
    pub fn event(&mut self, event: Projection) -> Result<(), CoreError> {
        self.sequence = self
            .sequence
            .checked_add(1)
            .ok_or(CoreError::IngressRejected)?;
        let ingress_id = format!("{}/{}", self.context.attempt_id, self.sequence);
        self.append(IngressEvent::new(ingress_id, event))
            .map(|_| ())
    }

    /// Return the cursor only once Core commits this delivery.
    pub fn append(&mut self, event: IngressEvent) -> Result<u64, CoreError> {
        let terminal = match &event.projection {
            Projection::Terminal(outcome) => Some(*outcome),
            _ => None,
        };
        let requester = self.requester.to_owned();
        let context = self.context.clone();
        let cursor = self.client.call(move |core, authority| {
            core.append_attempt(&requester, &context, event, authority)
        })?;
        if terminal.is_some() {
            self.terminal = terminal;
        }
        Ok(cursor)
    }

    pub fn detail(&self, detail_ref: &str, content: &str) -> Result<(), CoreError> {
        let requester = self.requester.to_owned();
        let context = self.context.clone();
        let detail_ref = detail_ref.to_owned();
        let content = content.to_owned();
        self.client.call(move |core, authority| {
            core.insert_attempt_detail(&requester, &context, &detail_ref, &content, authority)
        })
    }
}
