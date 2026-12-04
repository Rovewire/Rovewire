use std::path::PathBuf;

use rovewire_core::CoreError;
use rovewire_core::host::{AttemptContext, IngressEvent};
use rovewire_gateway::{DeliveryIngress, Executor};
use rovewire_host_adapter::{Delivery, FakeHost, HostAdapter, NativeEvent, NativeOutcome};
use rovewire_protocol::session::AgentAttemptOutcome;

struct LostAck<'a, 'scope, 'client> {
    inner: &'a mut DeliveryIngress<'scope, 'client>,
    committed: Option<u64>,
}

impl Delivery for LostAck<'_, '_, '_> {
    fn detail(&mut self, reference: &str, content: &str) -> Result<(), CoreError> {
        self.inner.detail(reference, content)
    }

    fn append(&mut self, event: IngressEvent) -> Result<u64, CoreError> {
        self.committed = Some(self.inner.append(event)?);
        Err(CoreError::Storage(
            "fixture dropped a committed cursor response".into(),
        ))
    }
}

pub struct RestartingExecutor {
    pub outbox: PathBuf,
    pub host: PathBuf,
}

impl Executor for RestartingExecutor {
    fn execute(
        &mut self,
        context: &AttemptContext,
        delivery: &mut DeliveryIngress<'_, '_>,
    ) -> Result<(), CoreError> {
        let committed = {
            let host = FakeHost::open(
                &self.host,
                vec![
                    NativeEvent::Output("replay me".into()),
                    NativeEvent::Output("next position".into()),
                    NativeEvent::Terminal(NativeOutcome::Completed),
                ],
            )?;
            let mut adapter = HostAdapter::open(&self.outbox, "fixture", host)?;
            let mut lossy = LostAck {
                inner: delivery,
                committed: None,
            };
            assert!(matches!(
                adapter.drive(context, &mut lossy),
                Err(CoreError::Storage(_))
            ));
            lossy.committed.unwrap()
        };

        let host = FakeHost::open(&self.host, vec![])?;
        let mut adapter = HostAdapter::open(&self.outbox, "fixture", host)?;
        let mut replay = LostAck {
            inner: delivery,
            committed: None,
        };
        assert!(matches!(
            adapter.drive(context, &mut replay),
            Err(CoreError::Storage(_))
        ));
        assert_eq!(replay.committed, Some(committed));
        assert_eq!(
            adapter.drive(context, delivery)?.outcome,
            AgentAttemptOutcome::Completed
        );
        Ok(())
    }
}
