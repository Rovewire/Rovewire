use rovewire_core::CoreError;
use rovewire_core::host::{AttemptContext, EventSink, HostAdapter, IngressEvent, Projection};
use rovewire_core::store::NodeCore;

/// Runs inside the attempt admitted by Core. Returning success or failure is
/// the executor's terminal delivery. Core assigns cursors and finalizes it.
pub trait Executor: Send {
    fn execute(
        &mut self,
        context: &AttemptContext,
        delivery: &mut DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError>;
}

/// Ingress scoped to an admitted attempt and its synchronous Core event sink.
pub struct DeliveryIngress<'scope, 'sink> {
    core: &'scope NodeCore,
    session_id: &'scope str,
    /// Stable prefix of the adapter-minted ingress identities. One admitted
    /// Attempt executes once, so `attempt_id/counter` is reproducible across
    /// transport retries and adapter restarts.
    ingress_prefix: String,
    sequence: u64,
    sink: &'scope mut EventSink<'sink>,
}

impl DeliveryIngress<'_, '_> {
    /// Project one event into the admitted attempt. The adapter mints the
    /// ingress identity before the event reaches Core, so a re-delivery of the
    /// same logical event resolves to the cursor already assigned to the
    /// original delivery instead of appending a second entry.
    pub fn event(&mut self, event: Projection) -> Result<(), CoreError> {
        self.sequence += 1;
        let ingress_id = format!("{}/{}", self.ingress_prefix, self.sequence);
        (self.sink)(Ok(IngressEvent::new(ingress_id, event))).map(|_| ())
    }

    pub fn detail(&self, detail_ref: &str, content: &str) -> Result<(), CoreError> {
        self.core
            .insert_detail(self.session_id, detail_ref, content)
    }
}

pub(crate) struct IngressAdapter<'a> {
    pub(crate) core: &'a NodeCore,
    pub(crate) executor: &'a mut dyn Executor,
}

impl HostAdapter for IngressAdapter<'_> {
    fn run(&mut self, context: &AttemptContext, mut sink: EventSink<'_>) -> Result<(), CoreError> {
        self.executor.execute(
            context,
            &mut DeliveryIngress {
                core: self.core,
                session_id: &context.session_id,
                ingress_prefix: context.attempt_id.clone(),
                sequence: 0,
                sink: &mut sink,
            },
        )
    }
}
