//! Executor-side ingress boundary.
//!
//! An executor runs off the Core worker thread and delivers classified events
//! through a transport scoped to one committed admission. The boundary lives
//! in Core so a host driver and a Gateway can share it without a crate cycle;
//! the transport itself is supplied by the caller.

use crate::CoreError;
use crate::host::{AttemptContext, IngressEvent, Projection};
use rovewire_protocol::session::AgentAttemptOutcome;

/// Durable Core transport used by one executor. Implementations recheck the
/// requester's authorization on every call.
pub trait IngressSink {
    /// Commit one ingress event and return its Session cursor, or the original
    /// cursor of an already committed ingress identity.
    fn append(
        &self,
        requester: &str,
        context: &AttemptContext,
        event: IngressEvent,
    ) -> Result<u64, CoreError>;

    /// Register a lazy detail against the same admission.
    fn detail(
        &self,
        requester: &str,
        context: &AttemptContext,
        detail_ref: &str,
        content: &str,
    ) -> Result<(), CoreError>;
}

/// Executes an admitted Attempt off the Core worker.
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
    client: &'client dyn IngressSink,
    sequence: u64,
    terminal: Option<AgentAttemptOutcome>,
}

impl<'scope, 'client> DeliveryIngress<'scope, 'client> {
    pub fn new(
        requester: &'scope str,
        context: &'scope AttemptContext,
        client: &'client dyn IngressSink,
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
        let cursor = self.client.append(self.requester, self.context, event)?;
        if terminal.is_some() {
            self.terminal = terminal;
        }
        Ok(cursor)
    }

    pub fn detail(&self, detail_ref: &str, content: &str) -> Result<(), CoreError> {
        self.client
            .detail(self.requester, self.context, detail_ref, content)
    }

    /// Terminal outcome delivered through this ingress, if any.
    pub fn terminal(&self) -> Option<AgentAttemptOutcome> {
        self.terminal
    }
}
