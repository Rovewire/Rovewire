use rovewire_core::CoreError;
use rovewire_core::executor::IngressSink;
use rovewire_core::host::{AttemptContext, IngressEvent};

use crate::core_service::IngressClient;

pub use rovewire_core::executor::{DeliveryIngress, Executor};

impl IngressSink for IngressClient {
    fn append(
        &self,
        requester: &str,
        context: &AttemptContext,
        event: IngressEvent,
    ) -> Result<u64, CoreError> {
        let requester = requester.to_owned();
        let context = context.clone();
        self.call(move |core, authority| {
            core.append_attempt(&requester, &context, event, authority)
        })
    }

    fn detail(
        &self,
        requester: &str,
        context: &AttemptContext,
        detail_ref: &str,
        content: &str,
    ) -> Result<(), CoreError> {
        let requester = requester.to_owned();
        let context = context.clone();
        let detail_ref = detail_ref.to_owned();
        let content = content.to_owned();
        self.call(move |core, authority| {
            core.insert_attempt_detail(&requester, &context, &detail_ref, &content, authority)
        })
    }
}
