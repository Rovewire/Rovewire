use crate::{
    ipc::{self, Frame, Session},
    layout::Layout,
    platform::{DesktopPlatform, Instance, OwnedService},
};
use serde_json::{Value, json};
use std::io;

pub fn launch(platform: &impl DesktopPlatform) -> io::Result<()> {
    run(platform, &Layout::current(platform)?)
}

pub fn run(platform: &impl DesktopPlatform, layout: &Layout) -> io::Result<()> {
    let Instance::Primary(guard) = platform.acquire_instance()? else {
        return Ok(());
    };
    layout.prepare(platform)?;
    let mut session = Session::new()?;
    let mut child =
        platform.spawn_owned(guard, layout, &ipc::random_hex()?, session.credential())?;
    let mut browser = Browser::default();
    loop {
        let frame = child.receive(browser.url.is_none(), &mut || {
            // The initial open also fulfils any wake during startup.
            if let Some(url) = &browser.url {
                let _ = platform.open_browser(url);
            }
        })?;
        if let Some(ack) = session.accept(&frame)? {
            child.send(&ack)?;
            continue;
        }
        let (reply, shutdown) = match frame {
            Frame::Request { id, method, params } => {
                match browser.request(platform, &method, params) {
                    Ok(()) => (
                        Frame::Result {
                            id,
                            result: json!({}),
                        },
                        method == "service.shutdown",
                    ),
                    Err(code) => (
                        Frame::Error {
                            id,
                            code: code.into(),
                        },
                        false,
                    ),
                }
            }
            Frame::Cancel { id } => (
                Frame::Error {
                    id,
                    code: "cancelled".into(),
                },
                false,
            ),
            _ => return Err(io::ErrorKind::InvalidData.into()),
        };
        session.reply(&reply)?;
        child.send(&reply)?;
        if shutdown {
            return child.finish();
        }
    }
}

#[derive(Default)]
struct Browser {
    url: Option<String>,
}

impl Browser {
    fn request(
        &mut self,
        platform: &impl DesktopPlatform,
        method: &str,
        params: Value,
    ) -> Result<(), &'static str> {
        match method {
            "service.ready" => {
                if self.url.is_some() {
                    return Err("already_ready");
                }
                let url = params["url"]
                    .as_str()
                    .filter(|url| workbench_url(url))
                    .ok_or("invalid_url")?;
                self.url = Some(url.into());
            }
            "browser.open" => {
                let url = self.url.as_ref().ok_or("not_ready")?;
                if let Some(requested) = params.get("url")
                    && requested != url
                {
                    return Err("invalid_url");
                }
            }
            "service.shutdown" => return Ok(()),
            _ => return Err("unsupported_capability"),
        }
        platform
            .open_browser(self.url.as_deref().unwrap())
            .map_err(|_| "browser_open_failed")
    }
}

// ShellExecute must only receive the workbench origin, never a scheme,
// executable, arbitrary path or external URL supplied by another process.
fn workbench_url(url: &str) -> bool {
    ["http://127.0.0.1:", "http://[::1]:"]
        .into_iter()
        .any(|prefix| {
            let Some(port) = url.strip_suffix('/').unwrap_or(url).strip_prefix(prefix) else {
                return false;
            };
            port.len() <= 5
                && port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u16>().is_ok_and(|n| n != 0)
        })
}
