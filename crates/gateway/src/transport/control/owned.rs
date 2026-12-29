//! Lifetime of one adapter started over the private owner channel.
use std::{io, time::Duration};
use tokio::{
    process::{Child, ChildStdout, Command},
    time::{Instant, timeout, timeout_at},
};

#[cfg(windows)]
mod windows_job;

const REAP_GRACE: Duration = Duration::from_secs(2);

// EOF can precede process exit. Conversely, a descendant can hold the pipe
// open after the root has exited. Only the root determines when to return.
async fn drain_until_exit<T>(
    stdout: &mut (impl tokio::io::AsyncRead + Unpin),
    exit: impl Future<Output = T>,
) -> T {
    let mut sink = tokio::io::sink();
    tokio::pin!(exit);
    tokio::select! {
        result = &mut exit => result,
        _ = tokio::io::copy(stdout, &mut sink) => exit.await,
    }
}

pub(super) struct OwnedAdapter {
    pub(super) process: Child,
    // A timed-out unregister must leave the reader open for the next wait.
    release_output: Option<ChildStdout>,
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
            release_output: None,
            #[cfg(windows)]
            job,
        })
    }

    fn release_tree(&mut self) {
        // Close even if the slot is retained for recovery after an unexpected exit.
        #[cfg(windows)]
        drop(self.job.take());
        self.release_output = None;
    }

    pub(super) fn exited(&mut self) -> io::Result<bool> {
        if self.process.try_wait()?.is_none() {
            return Ok(false);
        }
        self.release_tree();
        Ok(true)
    }

    // Only enter once no more replies can be consumed. A late inventory frame
    // may fill the pipe before the adapter can finish its own cleanup.
    pub(super) async fn wait_draining(&mut self) -> io::Result<()> {
        drop(self.process.stdin.take());
        if self.release_output.is_none() {
            self.release_output = self.process.stdout.take();
        }
        if let Some(stdout) = &mut self.release_output {
            drain_until_exit(stdout, self.process.wait()).await?;
        } else {
            self.process.wait().await?;
        }
        self.release_tree();
        Ok(())
    }

    // Only final owner shutdown may force an active generation to exit. A
    // regular unregister must preserve the adapter's wait_confirmation reply.
    pub(super) async fn shutdown(&mut self, notify: bool, deadline: Instant) {
        // No subsequent command can consume a late reply. Send the normal stop
        // frame when possible, then signal EOF without waiting for an ACK.
        if notify && let Some(input) = &mut self.process.stdin {
            let send_by = deadline.min(Instant::now() + Duration::from_secs(1));
            let _ = timeout_at(
                send_by,
                crate::wire::write_frame(input, br#"{"op":"stop"}"#),
            )
            .await;
        }
        if !matches!(timeout_at(deadline, self.wait_draining()).await, Ok(Ok(()))) {
            self.release_tree();
            let _ = self.process.start_kill();
            let _ = timeout(REAP_GRACE, self.process.wait()).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Slot, read_reply};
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
        let Ok(role) = std::env::var(ROLE) else {
            return;
        };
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
        if matches!(role.as_str(), "reject" | "accept" | "exit-on-stop") {
            let mut frame = [0; 17];
            input.read_exact(&mut frame).unwrap();
            assert_eq!(&frame, b"\0\0\0\r{\"op\":\"stop\"}");
            if role == "exit-on-stop" {
                // Hold the output pipe on the leaf's silent stderr. Neither
                // test harness may print a banner or footer into the reply.
                let _leaf = fixture("leaf")
                    .as_std_mut()
                    .stdin(Stdio::inherit())
                    .stdout(Stdio::null())
                    .stderr(std::io::stdout())
                    .spawn()
                    .unwrap();
                std::process::exit(0);
            }
            let reply: &[u8] = if role == "reject" {
                br#"{"error":"wait_confirmation"}"#
            } else {
                br#"{"stopped":true}"#
            };
            output
                .write_all(&(reply.len() as u32).to_be_bytes())
                .unwrap();
            output.write_all(reply).unwrap();
            output.flush().unwrap();
        }
        let mut rest = Vec::new();
        input.read_to_end(&mut rest).unwrap();
        assert!(rest.is_empty());
        if role == "busy" {
            // A late inventory reply can exceed the pipe's buffer.
            let roots = vec![r#"{"path":"/project","count":1}"#; 28_000].join(",");
            let frame = format!(r#"{{"roots":[{roots}]}}"#);
            output
                .write_all(&(frame.len() as u32).to_be_bytes())
                .unwrap();
            output.write_all(frame.as_bytes()).unwrap();
            output.flush().unwrap();
        }
    }

    async fn ready(role: &str) -> OwnedAdapter {
        let mut adapter = OwnedAdapter::spawn(&mut fixture(role)).unwrap();
        let process = &mut adapter.process;
        let input = process.stdin.as_mut().unwrap();
        input.write_all(&[1]).await.unwrap();
        // Skip the test harness banner. Only the active fixture emits NUL.
        let out = process.stdout.as_mut().unwrap();
        timeout(LIMIT, async { while out.read_u8().await.unwrap() != 0 {} })
            .await
            .unwrap();
        adapter
    }

    fn draining_slot(child: OwnedAdapter) -> Slot {
        Slot {
            child,
            ready: serde_json::Value::Null,
            launch: serde_json::Value::Null,
            revision: 0,
            roots: Default::default(),
            grants: Vec::new(),
            retired: Vec::new(),
            supervisor: None,
            phase: "draining",
        }
    }

    #[tokio::test]
    async fn stdout_eof_and_root_exit_can_arrive_in_either_order() {
        let mut eof = tokio::io::empty();
        let (finish, exit) = tokio::sync::oneshot::channel();
        let wait = drain_until_exit(&mut eof, exit);
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("EOF alone must not release a running root"),
            _ = std::future::ready(()) => {}
        }
        finish.send(()).unwrap();
        timeout(LIMIT, wait).await.unwrap().unwrap();

        let (mut output, inherited) = tokio::io::duplex(1);
        timeout(LIMIT, drain_until_exit(&mut output, std::future::ready(())))
            .await
            .unwrap();
        drop(inherited);
    }

    #[tokio::test]
    async fn unregister_retries_a_late_inventory_drain_without_closing_the_pipe() {
        let mut slot = draining_slot(ready("busy").await);
        slot.phase = "recovery_required";
        // An expired RPC has removed stdin. Hold the writer outside the slot
        // to delay the late reply until the first wait has been cancelled.
        let writer = slot.child.process.stdin.take().unwrap();
        tokio::select! {
            biased;
            result = slot.stop() => panic!("unexpected early release: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        assert_eq!(slot.phase, "releasing");
        assert!(!slot.child.exited().unwrap());
        #[cfg(windows)]
        assert!(slot.child.job.is_some());
        drop(writer);
        timeout(LIMIT, slot.stop()).await.unwrap().unwrap();
        assert!(slot.child.process.try_wait().unwrap().unwrap().success());
        #[cfg(windows)]
        assert!(slot.child.job.is_none());
    }

    #[tokio::test]
    async fn accepted_unregister_sends_one_stop_then_eof() {
        let mut slot = draining_slot(ready("accept").await);
        timeout(LIMIT, slot.stop()).await.unwrap().unwrap();
        // The fixture checks the exact stop frame and rejects trailing bytes.
        assert!(slot.child.process.try_wait().unwrap().unwrap().success());
    }

    #[tokio::test]
    async fn unregister_observes_exit_during_stop_with_inherited_stdout() {
        let mut slot = draining_slot(ready("exit-on-stop").await);
        // The root cannot exit until it receives stop. The leaf holds the
        // output pipe until the owner closes stdin or releases the job.
        timeout(LIMIT, slot.stop()).await.unwrap().unwrap();
        assert_eq!(slot.phase, "releasing");
        assert!(slot.child.process.try_wait().unwrap().unwrap().success());
        #[cfg(windows)]
        assert!(slot.child.job.is_none());
    }

    #[tokio::test]
    async fn final_read_is_bounded_while_the_leaf_still_has_input() {
        let mut adapter = ready("exit-on-stop").await;
        // Without a Windows job, the leaf cannot close stdout until this
        // writer is dropped. The pending read must finish independently.
        let mut writer = adapter.process.stdin.take().unwrap();
        crate::wire::write_frame(&mut writer, br#"{"op":"stop"}"#)
            .await
            .unwrap();
        assert_eq!(
            timeout(LIMIT, read_reply(&mut adapter)).await.unwrap(),
            Err("disconnected")
        );
        assert!(adapter.process.try_wait().unwrap().unwrap().success());
        #[cfg(windows)]
        assert!(adapter.job.is_none());
        drop(writer);
        let mut output = adapter.process.stdout.take().unwrap();
        timeout(LIMIT, tokio::io::copy(&mut output, &mut tokio::io::sink()))
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn a_buffered_rejection_survives_root_exit_before_the_read() {
        let mut adapter = ready("reject").await;
        let input = adapter.process.stdin.as_mut().unwrap();
        crate::wire::write_frame(input, br#"{"op":"stop"}"#)
            .await
            .unwrap();
        // Waiting here signals EOF and guarantees exit wins the reply race.
        let status = timeout(LIMIT, adapter.process.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
        assert_eq!(
            timeout(LIMIT, read_reply(&mut adapter)).await.unwrap(),
            Err("wait_confirmation")
        );
        #[cfg(windows)]
        assert!(adapter.job.is_none());
    }

    #[tokio::test]
    async fn cancelling_a_pending_read_preserves_both_pipes_for_cleanup() {
        let mut slot = draining_slot(ready("accept").await);
        tokio::select! {
            biased;
            result = read_reply(&mut slot.child) => panic!("unexpected reply: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        assert!(slot.child.process.stdin.is_some());
        assert!(slot.child.process.stdout.is_some());
        assert!(!slot.child.exited().unwrap());
        timeout(LIMIT, slot.stop()).await.unwrap().unwrap();
        assert!(slot.child.process.try_wait().unwrap().unwrap().success());
    }

    #[tokio::test]
    async fn rejected_unregister_keeps_both_pipes_and_the_generation_alive() {
        let mut slot = draining_slot(ready("reject").await);
        assert_eq!(
            timeout(LIMIT, slot.stop()).await.unwrap(),
            Err("wait_confirmation")
        );
        assert_eq!(slot.phase, "draining");
        assert!(slot.child.process.stdin.is_some());
        assert!(slot.child.process.stdout.is_some());
        assert!(!slot.child.exited().unwrap());
        slot.child.shutdown(false, Instant::now() + LIMIT).await;
        assert!(slot.child.process.try_wait().unwrap().unwrap().success());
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
    async fn release_observes_root_exit_while_a_descendant_holds_stdout() {
        let mut slot = draining_slot(ready("tree").await);
        let writer = slot.child.process.stdin.take().unwrap();
        slot.phase = "releasing";
        // Only the fixture root exits. The leaf cannot close its inherited
        // stdout until the owner observes root exit and releases this job.
        slot.child.process.start_kill().unwrap();
        timeout(LIMIT, slot.stop()).await.unwrap().unwrap();
        assert!(slot.child.job.is_none());
        drop(writer);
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
