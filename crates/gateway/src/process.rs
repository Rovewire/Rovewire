use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::{Child, Command};
use tokio::time::timeout;

use crate::transport::deadline;
use crate::wire::{MAX_HELLO_BYTES, decode, read_frame};
use crate::{EndpointAddr, GatewayError};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(35);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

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
            let mut stdout = child.stdout.take().ok_or_else(GatewayError::unavailable)?;
            let bytes = read_frame(&mut stdout, MAX_HELLO_BYTES).await?;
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

    pub fn addr(&self) -> &EndpointAddr {
        &self.addr
    }

    /// Requests graceful shutdown by closing stdin and reaps the child.
    pub async fn dispose(mut self) -> Result<(), GatewayError> {
        drop(self.child.stdin.take());
        match timeout(STOP_TIMEOUT, self.child.wait()).await {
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
    deadline(STOP_TIMEOUT, async {
        child.kill().await.map_err(|_| GatewayError::unavailable())
    })
    .await
}
