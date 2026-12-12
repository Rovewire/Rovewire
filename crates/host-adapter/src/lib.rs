mod fake;
mod lifecycle;
mod outbox;
mod projection;
pub mod recovery;

use std::path::Path;

use rovewire_core::CoreError;
use rovewire_core::executor::{DeliveryIngress, Executor};
use rovewire_core::host::{AttemptContext, IngressEvent, Projection};
use rovewire_protocol::session::AgentAttemptOutcome;

pub use fake::FakeHost;
pub use lifecycle::{
    ADAPTER_LIFECYCLE_V1, AdapterLifecycleAck, AdapterLifecycleFrame, AdapterLifecycleMessage,
    GatewayLifecycleEvent, MAX_LIFECYCLE_FRAME_BYTES,
};
pub use projection::{NativeEvent, NativeOutcome, NativeToolCall, RequiredContent, ToolStatus};

use outbox::{Outbox, Pending};
use projection::{Projected, gap_event, project, safe_label};

/// Access to an execution host and its replayable native event log.
/// The adapter calls start at most once and never on recovery.
pub trait NativeHost: Send {
    fn start(&mut self, context: &AttemptContext) -> Result<(), CoreError>;

    /// Absolute position of the last entry before this Attempt's first entry.
    /// The outbox seeds its checkpoint with this value so positions stay
    /// absolute across the session lifetime.
    fn start_position(&self, _context: &AttemptContext) -> Result<Option<u64>, CoreError> {
        Ok(None)
    }

    /// Read the next event after position, waiting while execution is live.
    /// None means the source cannot provide another event.
    fn next(&mut self, attempt_id: &str, position: u64) -> Result<Option<NativeEntry>, CoreError>;
}

pub struct NativeEntry {
    pub position: u64,
    pub event: NativeEvent,
}

/// A transport scoped to a single admitted Attempt. An event response is the
/// original committed cursor, or 0 for an omitted event.
pub trait Delivery {
    fn detail(&mut self, reference: &str, content: &str) -> Result<(), CoreError>;
    fn append(&mut self, event: IngressEvent) -> Result<u64, CoreError>;
}

impl Delivery for DeliveryIngress<'_, '_> {
    fn detail(&mut self, reference: &str, content: &str) -> Result<(), CoreError> {
        DeliveryIngress::detail(self, reference, content)
    }

    fn append(&mut self, event: IngressEvent) -> Result<u64, CoreError> {
        DeliveryIngress::append(self, event)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct RunReport {
    pub outcome: AgentAttemptOutcome,
    pub adaptation_gap: Option<String>,
}

/// One driver at a time owns an Attempt. Reopen the same outbox only after
/// the previous driver has stopped.
pub struct HostAdapter<H> {
    host: H,
    namespace: String,
    outbox: Outbox,
}

impl<H: NativeHost> HostAdapter<H> {
    pub fn open(path: impl AsRef<Path>, namespace: &str, host: H) -> Result<Self, CoreError> {
        if namespace.is_empty() || namespace == "rovewire" || safe_label(namespace) != namespace {
            return Err(CoreError::IngressRejected);
        }
        Ok(Self {
            host,
            namespace: namespace.into(),
            outbox: Outbox::open(path.as_ref())?,
        })
    }

    pub fn drive(
        &mut self,
        context: &AttemptContext,
        delivery: &mut dyn Delivery,
    ) -> Result<RunReport, CoreError> {
        if self.outbox.reserve(context)? {
            self.host.start(context)?;
            if let Some(start) = self.host.start_position(context)? {
                self.outbox.set_start(context, start)?;
            }
        }

        loop {
            let checkpoint = self.outbox.load(context)?;
            if let Some(outcome) = checkpoint.terminal {
                return Ok(RunReport {
                    outcome,
                    adaptation_gap: checkpoint.gap,
                });
            }
            let pending = if let Some(pending) = checkpoint.pending {
                pending
            } else {
                let position = checkpoint
                    .position
                    .checked_add(1)
                    .ok_or(CoreError::IngressRejected)?;
                let (projection, source_lost) = if checkpoint.source_lost {
                    (
                        Ok(Projected::from(Projection::Terminal(
                            AgentAttemptOutcome::OutcomeUnknown,
                        ))),
                        false,
                    )
                } else {
                    match self.host.next(&context.attempt_id, checkpoint.position)? {
                        Some(entry) if entry.position == position => (
                            project(&self.namespace, entry.event, checkpoint.gap.is_some()),
                            false,
                        ),
                        _ => (
                            Err("host native log is missing a required position".into()),
                            true,
                        ),
                    }
                };
                let (projected, gap) = match projection {
                    Ok(projected) => (projected, None),
                    Err(reason) => (Projected::from(gap_event(&reason)), Some(reason)),
                };
                let pending = Pending {
                    position,
                    event: IngressEvent::new(
                        format!("{}/{position}", context.attempt_id),
                        projected.event,
                    ),
                    detail: projected.detail,
                    gap,
                    source_lost,
                };
                self.outbox.stage(context, &pending)?;
                pending
            };
            if let Some(detail) = &pending.detail {
                delivery.detail(&detail.reference, &detail.content)?;
            }
            let terminal = match &pending.event.projection {
                Projection::Terminal(outcome) => Some(*outcome),
                _ => None,
            };
            acknowledge(delivery, pending.event.clone())?;
            self.outbox.acknowledge(context, &pending, terminal)?;
            if let Some(outcome) = terminal {
                return Ok(RunReport {
                    outcome,
                    adaptation_gap: checkpoint.gap,
                });
            }
        }
    }
}

impl<H: NativeHost> Executor for HostAdapter<H> {
    fn execute(
        &mut self,
        context: &AttemptContext,
        delivery: &mut DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError> {
        let report = self.drive(context, delivery)?;
        if let Some(gap) = report.adaptation_gap {
            return Err(CoreError::AdaptationGap(gap));
        }
        Ok(())
    }
}

fn acknowledge(delivery: &mut dyn Delivery, event: IngressEvent) -> Result<(), CoreError> {
    let omitted = event.projection == Projection::HostOnly;
    let cursor = delivery.append(event)?;
    if (cursor == 0) != omitted {
        return Err(CoreError::Integrity);
    }
    Ok(())
}
