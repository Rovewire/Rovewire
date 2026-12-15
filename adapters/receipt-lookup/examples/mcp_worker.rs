//! Local stdio harness for a single enrolled project.test requester.
//! Run against the authorization fixture with one saved submission binding.

use rovewire_receipt_adapter::{ScopedLookup, WorkerReply, mcp};
use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

struct Worker {
    workspace: PathBuf,
    peer: String,
    request: String,
    digest: String,
}

impl Worker {
    fn read(&self, operation: &str) -> io::Result<String> {
        let worker = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../experiments/authorization/relay_worker.py");
        let output = Command::new("python3")
            .arg("-B")
            .arg(worker)
            .arg(&self.workspace)
            .args([operation, &self.peer, &self.request])
            .stdin(Stdio::null())
            .output()?;
        if !output.status.success() {
            return Err(io::Error::other("worker lookup failed"));
        }
        let mut line = String::from_utf8(output.stdout).map_err(io::Error::other)?;
        if line.pop() != Some('\n') {
            return Err(io::Error::other("incomplete worker response"));
        }
        Ok(line)
    }
}

impl ScopedLookup for Worker {
    fn lookup(&self, request_id: &str) -> io::Result<Option<WorkerReply>> {
        if request_id != self.request {
            return Ok(None);
        }
        let wire = self.read("lookup")?;
        if wire == "not_found" {
            return Ok(None);
        }
        Ok(Some(WorkerReply {
            expected_digest: self.digest.clone(),
            wire,
            record: serde_json::from_str(&self.read("task-record")?)?,
        }))
    }
}

fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [workspace, peer, request, digest] = args.as_slice() else {
        return Err(io::Error::other(
            "expected workspace, peer, request and digest",
        ));
    };
    let worker = Worker {
        workspace: workspace.into(),
        peer: peer.clone(),
        request: request.clone(),
        digest: digest.clone(),
    };
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    loop {
        let mut line = String::new();
        if input.by_ref().take(65537).read_line(&mut line)? == 0 {
            return Ok(());
        }
        if !line.ends_with('\n') || line.len() > 65536 {
            return Err(io::Error::other("invalid stdio frame length"));
        }
        if let Some(response) = mcp::reply(&worker, &serde_json::from_str(&line)?) {
            writeln!(output, "{response}")?;
            output.flush()?;
        }
    }
}
