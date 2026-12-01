use rovewire_core::CoreError;
use rovewire_core::host::{AttemptContext, EventSink, HostAdapter, Projection};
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
    sink: &'scope mut EventSink<'sink>,
}

impl DeliveryIngress<'_, '_> {
    pub fn event(&mut self, event: Projection) {
        (self.sink)(Ok(event));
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
                sink: &mut sink,
            },
        )
    }
}
