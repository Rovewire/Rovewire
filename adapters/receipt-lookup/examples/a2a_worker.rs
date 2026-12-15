//! Local fixture. Read mode binds a single task. Early cancellation requires a
//! separate host-selected mode and an authenticated membership deadline.

mod worker;

use rovewire_protocol::receipt::LookupReceipt;
use rovewire_protocol::report::ReportManifest;
use rovewire_receipt_adapter::a2a::early_cancel::{self, Decision, ScopedCancellation};
use rovewire_receipt_adapter::a2a::{self, PublishedReport, TaskBinding, TaskLookup};
use rovewire_receipt_adapter::{ScopedLookup, WorkerReply};
use std::fs::File;
use std::io;
use std::path::Path;
use worker::Worker;

struct CancelScope<'a> {
    workspace: &'a Path,
    peer: &'a str,
    membership_end: u64,
}

impl ScopedCancellation for CancelScope<'_> {
    fn cancel_before_acceptance(&self, request_id: &str, deadline: u64) -> io::Result<Decision> {
        let line = worker::invoke(
            self.workspace,
            "cancel-leased",
            self.peer,
            &[
                &self.membership_end.to_string(),
                request_id,
                &deadline.to_string(),
            ],
        )?;
        match line.as_str() {
            "cancelled_before_acceptance" => Ok(Decision::Recorded),
            "denied" => Ok(Decision::MembershipDenied),
            "invalid_deadline" => Ok(Decision::InvalidDeadline),
            "conflict" => Ok(Decision::Conflict),
            wire => match LookupReceipt::decode(wire)? {
                LookupReceipt::Task { .. } => Ok(Decision::AlreadyAccepted),
                LookupReceipt::NotFound => Err(io::Error::other("missing cancellation decision")),
            },
        }
    }
}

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
    if let [mode, workspace, peer, membership_end] = args.as_slice()
        && mode == "cancel"
    {
        let source = CancelScope {
            workspace: Path::new(workspace),
            peer,
            membership_end: membership_end.parse().map_err(io::Error::other)?,
        };
        return worker::serve(|frame| {
            early_cancel::reply(
                &source,
                frame["version"].as_str().unwrap_or_default(),
                frame["extensions"].as_str().unwrap_or_default(),
                &frame["message"],
            )
        });
    }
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
