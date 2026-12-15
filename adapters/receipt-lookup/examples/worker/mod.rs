use rovewire_receipt_adapter::{ScopedLookup, WorkerReply};
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub struct Worker {
    pub workspace: PathBuf,
    peer: String,
    pub request: String,
    digest: String,
}

impl Worker {
    pub fn new(workspace: &str, peer: &str, request: &str, digest: &str) -> Self {
        Self {
            workspace: workspace.into(),
            peer: peer.into(),
            request: request.into(),
            digest: digest.into(),
        }
    }

    pub fn read(&self, operation: &str) -> io::Result<String> {
        invoke(&self.workspace, operation, &self.peer, &[&self.request])
    }
}

pub fn invoke(
    workspace: &Path,
    operation: &str,
    peer: &str,
    arguments: &[&str],
) -> io::Result<String> {
    let worker = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../experiments/authorization/relay_worker.py");
    let output = Command::new("python3")
        .arg("-B")
        .arg(worker)
        .arg(workspace)
        .args([operation, peer])
        .args(arguments)
        .stdin(Stdio::null())
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other("worker operation failed"));
    }
    let mut line = String::from_utf8(output.stdout).map_err(io::Error::other)?;
    if line.pop() != Some('\n') {
        return Err(io::Error::other("incomplete worker response"));
    }
    Ok(line)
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

pub fn serve(reply: impl Fn(&serde_json::Value) -> Option<serde_json::Value>) -> io::Result<()> {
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
        if let Some(response) = reply(&serde_json::from_str(&line)?) {
            writeln!(output, "{response}")?;
            output.flush()?;
        }
    }
}
