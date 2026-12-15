//! Stdio bridge for a local A2A test host with one saved task binding.

mod worker;

use rovewire_protocol::report::ReportManifest;
use rovewire_receipt_adapter::a2a::{self, PublishedReport, TaskBinding, TaskLookup};
use rovewire_receipt_adapter::{ScopedLookup, WorkerReply};
use std::fs::File;
use std::io;
use worker::Worker;

struct AssignedTask {
    worker: Worker,
    task_id: String,
    context_id: String,
    worker_task: String,
}

impl ScopedLookup for AssignedTask {
    fn lookup(&self, request_id: &str) -> io::Result<Option<WorkerReply>> {
        self.worker.lookup(request_id)
    }
}

impl a2a::RequestLookup for AssignedTask {
    fn task_id_for_request(&self, request_id: &str) -> io::Result<Option<String>> {
        Ok((request_id == self.worker.request).then(|| self.task_id.clone()))
    }
}

impl TaskLookup for AssignedTask {
    fn binding(&self, task_id: &str) -> io::Result<Option<TaskBinding>> {
        Ok((self.task_id == task_id).then(|| TaskBinding {
            task_id: self.task_id.clone(),
            context_id: self.context_id.clone(),
            request_id: self.worker.request.clone(),
            worker_task: self.worker_task.clone(),
        }))
    }

    fn report(&self, task: &TaskBinding) -> io::Result<Option<PublishedReport>> {
        // The adapter has matched this canonical UUID to the worker's receipt.
        // A manifest display name never chooses a file on disk.
        let path = self
            .worker
            .workspace
            .join(format!("{}.json", task.worker_task));
        let manifest = ReportManifest::decode(&self.worker.read("manifest")?)?;
        Ok(Some(PublishedReport {
            manifest,
            content: Box::new(File::open(path)?),
        }))
    }
}

fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [
        workspace,
        peer,
        request,
        digest,
        task_id,
        context_id,
        worker_task,
        base,
    ] = args.as_slice()
    else {
        return Err(io::Error::other(
            "expected workspace, peer, request, digest, task, context, worker task and artifact base",
        ));
    };
    let source = AssignedTask {
        worker: Worker::new(workspace, peer, request, digest),
        task_id: task_id.clone(),
        context_id: context_id.clone(),
        worker_task: worker_task.clone(),
    };
    worker::serve(|frame| {
        let version = frame["version"].as_str().unwrap_or_default();
        let extensions = frame["extensions"].as_str().unwrap_or_default();
        a2a::reply_with_request_lookup(&source, version, extensions, &frame["message"], base)
    })
}
