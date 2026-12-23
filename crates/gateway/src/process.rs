use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};
use tokio::time::timeout;

use crate::transport::{DEFAULT_DEADLINE, deadline};
use crate::wire::{MAX_HELLO_BYTES, decode, read_frame};
use crate::{EndpointAddr, GatewayError};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(35);
// The child can spend its full Gateway deadline draining before it exits.
const EXIT_GRACE: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = DEFAULT_DEADLINE.saturating_add(EXIT_GRACE);
const REAP_TIMEOUT: Duration = Duration::from_secs(5);

/// Owns a child created from the rovewire-gateway binary. An attached client
/// uses its own Peer and never receives this process handle.
pub struct OwnedGatewayProcess {
    child: Child,
    addr: EndpointAddr,
}

impl OwnedGatewayProcess {
    pub async fn spawn(
        executable: impl AsRef<Path>,
        configuration: impl AsRef<Path>,
    ) -> Result<Self, GatewayError> {
        let mut child = Command::new(executable.as_ref())
            .arg(configuration.as_ref())
            .arg("--owned")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| GatewayError::unavailable())?;

        let readiness = deadline(STARTUP_TIMEOUT, async {
            let stdout = child
                .stdout
                .as_mut()
                .ok_or_else(GatewayError::unavailable)?;
            let bytes = read_frame(stdout, MAX_HELLO_BYTES).await?;
            decode(&bytes)
        })
        .await;
        match readiness {
            Ok(addr) => Ok(Self { child, addr }),
            Err(error) => {
                drop(child.stdin.take());
                kill_and_reap(&mut child).await?;
                Err(error)
            }
        }
    }

    /// Serialized owner-only control. No credential travels over the public endpoint.
    pub async fn host_command(
        &mut self,
        request: &serde_json::Value,
    ) -> Result<serde_json::Value, GatewayError> {
        let data = crate::wire::encode(request, 1024 * 1024)?;
        crate::wire::write_frame(
            self.child
                .stdin
                .as_mut()
                .ok_or_else(GatewayError::unavailable)?,
            &data,
        )
        .await?;
        let bytes = read_frame(
            self.child
                .stdout
                .as_mut()
                .ok_or_else(GatewayError::unavailable)?,
            1024 * 1024,
        )
        .await?;
        decode(&bytes)
    }
    pub fn addr(&self) -> &EndpointAddr {
        &self.addr
    }

    /// Requests graceful shutdown by closing stdin and reaps the child.
    pub async fn dispose(self) -> Result<(), GatewayError> {
        self.dispose_within(STOP_TIMEOUT).await
    }

    async fn dispose_within(mut self, grace: Duration) -> Result<(), GatewayError> {
        drop(self.child.stdin.take());
        match timeout(grace, self.child.wait()).await {
            Ok(Ok(status)) if status.success() => Ok(()),
            Ok(_) => Err(GatewayError::unavailable()),
            Err(_) => {
                kill_and_reap(&mut self.child).await?;
                Err(GatewayError::timeout())
            }
        }
    }
}

async fn kill_and_reap(child: &mut Child) -> Result<(), GatewayError> {
    deadline(REAP_TIMEOUT, async {
        child.kill().await.map_err(|_| GatewayError::unavailable())
    })
    .await
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::{ErrorCode, SecretKey};

    #[tokio::test]
    async fn owned_dispose_kills_and_reaps_a_child_that_ignores_stdin() {
        let child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();
        let process = OwnedGatewayProcess {
            child,
            addr: EndpointAddr::new(SecretKey::generate().public()),
        };
        let error = process
            .dispose_within(Duration::from_millis(100))
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Timeout);
        assert!(!Path::new("/proc").join(pid.to_string()).exists());
    }
}
