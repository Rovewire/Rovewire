//! Lifetime of one adapter started over the private owner channel.
use std::{io, time::Duration};
use tokio::{
    process::{Child, Command},
    time::{Instant, timeout, timeout_at},
};

#[cfg(windows)]
mod windows_job;

const REAP_GRACE: Duration = Duration::from_secs(2);

pub(super) struct OwnedAdapter {
    pub(super) process: Child,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
}

impl OwnedAdapter {
    pub(super) fn spawn(command: &mut Command) -> io::Result<Self> {
        let process = command.kill_on_drop(true).spawn()?;
        // launch.mjs cannot start a native CLI until we send the first frame.
        // Fail closed on assignment errors, including unsupported nested jobs.
        #[cfg(windows)]
        let job = Some(windows_job::assign(&process)?);
        Ok(Self {
            process,
            #[cfg(windows)]
            job,
        })
    }

    fn release_tree(&mut self) {
        // Close even if the slot is retained for recovery after an unexpected exit.
        #[cfg(windows)]
        drop(self.job.take());
    }

    pub(super) fn exited(&mut self) -> io::Result<bool> {
        if self.process.try_wait()?.is_none() {
            return Ok(false);
        }
        self.release_tree();
        Ok(true)
    }

    pub(super) async fn wait(&mut self) -> io::Result<()> {
        self.process.wait().await?;
        self.release_tree();
        Ok(())
    }

    // Only final owner shutdown may force an active generation to exit. A
    // regular unregister must preserve the adapter's wait_confirmation reply.
    pub(super) async fn shutdown(&mut self, notify: bool, deadline: Instant) {
        // No subsequent command can consume a late reply. Send the normal stop
        // frame when possible, then signal EOF without waiting for an ACK.
        if notify
            && let Some(input) = &mut self.process.stdin
        {
            let send_by = deadline.min(Instant::now() + Duration::from_secs(1));
            let _ = timeout_at(send_by, crate::wire::write_frame(input, br#"{"op":"stop"}"#)).await;
        }
        drop(self.process.stdin.take());
        // A cancelled owner request can still produce a large reply. Drain it
        // without waiting for an inherited stdout handle after the root exits.
        let mut output = self.process.stdout.take();
        let graceful = async {
            if let Some(stdout) = &mut output {
                let mut sink = tokio::io::sink();
                tokio::select! {
                    result = self.wait() => return result,
                    _ = tokio::io::copy(stdout, &mut sink) => {}
                }
            }
            self.wait().await
        };
        if !matches!(timeout_at(deadline, graceful).await, Ok(Ok(()))) {
            self.release_tree();
            let _ = self.process.start_kill();
            let _ = timeout(REAP_GRACE, self.process.wait()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::process::Stdio;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const ROLE: &str = "ROVEWIRE_GATEWAY_OWNED_FIXTURE";
    const LIMIT: Duration = Duration::from_secs(10);

    // Re-enter this test binary, with no shell, SDK, installed agent or user state.
    fn fixture(role: &str) -> Command {
        let name = concat!(module_path!(), "::adapter_fixture");
        let test = name.split_once("::").unwrap().1;
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--ignored", "--nocapture", "--exact", test])
            .env(ROLE, role)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        command
    }

    #[test]
    #[ignore = "private subprocess for the managed adapter lifetime tests"]
    fn adapter_fixture() {
        let Ok(role) = std::env::var(ROLE) else { return };
        let mut input = std::io::stdin().lock();
        if role != "leaf" {
            // Like launch.mjs, wait for the owner before creating descendants.
            let mut start = [0];
            input.read_exact(&mut start).unwrap();
            assert_eq!(start, [1]);
        }
        #[cfg(windows)]
        if role == "tree" {
            let mut leaf = fixture("leaf")
                .as_std_mut()
                .stdin(Stdio::inherit())
                .stdout(Stdio::inherit())
                .spawn()
                .unwrap();
            assert!(leaf.wait().unwrap().success());
            return;
        }

        let mut output = std::io::stdout().lock();
        output.write_all(&[0]).unwrap();
        output.flush().unwrap();
        if role == "reject" {
            let mut frame = [0; 17];
            input.read_exact(&mut frame).unwrap();
            assert_eq!(&frame, b"\0\0\0\r{\"op\":\"stop\"}");
            let busy = br#"{"error":"wait_confirmation"}"#;
            output.write_all(&(busy.len() as u32).to_be_bytes()).unwrap();
            output.write_all(busy).unwrap();
            output.flush().unwrap();
        }
        let mut rest = Vec::new();
        input.read_to_end(&mut rest).unwrap();
        assert!(rest.is_empty());
        if role == "busy" {
            // A late inventory reply can exceed the pipe's buffer.
            output.write_all(&vec![b'x'; 900_000]).unwrap();
        }
    }

    async fn ready(role: &str) -> OwnedAdapter {
        let mut adapter = OwnedAdapter::spawn(&mut fixture(role)).unwrap();
        let process = &mut adapter.process;
        let input = process.stdin.as_mut().unwrap();
        input.write_all(&[1]).await.unwrap();
        // Skip the test harness banner. Only the active fixture emits NUL.
        let out = process.stdout.as_mut().unwrap();
        timeout(LIMIT, async {
            while out.read_u8().await.unwrap() != 0 {}
        })
        .await
        .unwrap();
        adapter
    }

    #[tokio::test]
    async fn shutdown_allows_eof_cleanup_after_a_busy_drain_or_rejected_stop() {
        for (role, notify) in [("busy", false), ("reject", true)] {
            let mut adapter = ready(role).await;
            adapter.shutdown(notify, Instant::now() + LIMIT).await;
            assert!(adapter.process.try_wait().unwrap().unwrap().success());
        }
    }

    #[tokio::test]
    async fn expired_grace_forces_reaping_only_the_owned_generation() {
        let mut stuck = ready("busy").await;
        let mut other = ready("reject").await;
        // Hold the writer open so the child cannot finish by observing EOF.
        let writer = stuck.process.stdin.take().unwrap();
        timeout(LIMIT, stuck.shutdown(false, Instant::now()))
            .await
            .unwrap();
        assert!(stuck.exited().unwrap());
        drop(writer);
        assert!(!other.exited().unwrap());
        other.shutdown(true, Instant::now() + LIMIT).await;
        assert!(other.process.try_wait().unwrap().unwrap().success());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn adapter_exit_and_cancelled_registration_both_release_descendants() {
        for cancelled in [false, true] {
            let mut adapter = ready("tree").await;
            let writer = adapter.process.stdin.take().unwrap();
            let mut output = adapter.process.stdout.take().unwrap();
            if cancelled {
                // Owner loss while waiting for a ready frame drops the generation.
                drop(adapter);
            } else {
                adapter.process.kill().await.unwrap();
                assert!(adapter.exited().unwrap());
            }
            // The leaf inherited both pipes. EOF here while its input is still
            // open proves it did not survive the root and retain the output pipe.
            timeout(LIMIT, tokio::io::copy(&mut output, &mut tokio::io::sink()))
                .await
                .unwrap()
                .unwrap();
            drop(writer);
        }
    }
}
