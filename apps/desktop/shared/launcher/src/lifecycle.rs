use crate::{
    adapters::CacheFileOp,
    ipc::{self, Frame, Session},
    layout::Layout,
    platform::{DesktopPlatform, Instance, OwnedService},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

pub fn launch(platform: &(impl DesktopPlatform + 'static)) -> io::Result<()> {
    run(platform, &Layout::current(platform)?)
}

/// Only shells able to check link counts and unlink the validated handles
/// should opt in to the private cache-removal capability.
pub fn launch_with_removal(
    platform: &(impl DesktopPlatform + 'static),
    operation: CacheFileOp,
) -> io::Result<()> {
    run_with_removal(platform, &Layout::current(platform)?, Some(operation))
}

pub fn run<P: DesktopPlatform + 'static>(platform: &P, layout: &Layout) -> io::Result<()> {
    run_with_removal(platform, layout, None)
}

pub fn run_with_removal<P: DesktopPlatform + 'static>(
    platform: &P,
    layout: &Layout,
    removal: Option<CacheFileOp>,
) -> io::Result<()> {
    let Instance::Primary(guard) = platform.acquire_instance()? else {
        return Ok(());
    };
    layout.prepare(platform)?;
    let mut session = Session::with_removal(removal.is_some())?;
    let mut child =
        platform.spawn_owned(guard, layout, &ipc::random_hex()?, session.credential())?;
    let mut browser = Browser::default();
    let mut offline = HashMap::<String, PathBuf>::new();
    let mut workers = HashMap::<String, Arc<AtomicBool>>::new();
    let (send, recv) = mpsc::sync_channel::<(Frame, Option<(String, PathBuf)>)>(16);
    loop {
        // The pipe stays on its owning thread. While native calls run, wait
        // for progress or completion without blocking input from another agent.
        if !workers.is_empty() {
            match recv.recv_timeout(Duration::from_millis(15)) {
                Ok((frame, selection)) => {
                    let id = match &frame {
                        Frame::Result { id, .. }
                        | Frame::Error { id, .. }
                        | Frame::Progress { id, .. } => id,
                        _ => return Err(io::ErrorKind::InvalidData.into()),
                    };
                    let cancelled = workers[id].load(Ordering::Relaxed);
                    if matches!(frame, Frame::Progress { .. }) && cancelled {
                        continue;
                    }
                    if !matches!(frame, Frame::Progress { .. }) {
                        workers.remove(id);
                    }
                    if !cancelled && let Some((agent, file)) = selection {
                        offline.insert(agent, file);
                    }
                    session.reply(&frame)?;
                    child.send(&frame)?;
                    if !child.pending_input()? {
                        continue;
                    }
                }
                Err(_) if !child.pending_input()? => continue,
                Err(_) => {}
            }
        }
        let frame = child.receive(browser.url.is_none(), &mut || {
            // The initial open also fulfils any wake during startup.
            if let Some(url) = &browser.url {
                let _ = platform.open_browser(url);
            }
        })?;
        if matches!(&frame,Frame::Cancel{id} if session.finished(id)) {
            continue;
        }
        if let Some(ack) = session.accept(&frame)? {
            child.send(&ack)?;
            continue;
        }
        let (reply, shutdown) = match frame {
            Frame::Request { id, method, params } => {
                if browser.url.is_some() && session.supports_worker(&method) {
                    if workers.len() >= 12 {
                        let reply = Frame::Error {
                            id,
                            code: "backpressure".into(),
                        };
                        session.reply(&reply)?;
                        child.send(&reply)?;
                        continue;
                    }
                    let cancel = Arc::new(AtomicBool::new(false));
                    workers.insert(id.clone(), cancel.clone());
                    let agent = params["agent_id"].as_str().unwrap_or("").to_owned();
                    let import = method == "adapter.install" && params["offline"] == true;
                    let path = if import { offline.remove(&agent) } else { None };
                    let send = send.clone();
                    let data = layout.data().to_owned();
                    std::thread::spawn(move || {
                        let mut selection = None;
                        let result =
                            P::worker()
                                .map_err(|_| "installation_io")
                                .and_then(|platform| {
                                    let mut progress = |received: usize, total: usize| {
                                        if cancel.load(Ordering::Relaxed) {
                                            return Err(io::ErrorKind::Interrupted.into());
                                        }
                                        let frame = Frame::Progress {
                                            id: id.clone(),
                                            progress: json!({"received":received, "total":total}),
                                        };
                                        send.send((frame, None))
                                            .map_err(|_| io::ErrorKind::BrokenPipe.into())
                                    };
                                    match method.as_str() {
                                        "discovery.scan" => {
                                            let mut rows = if params["only"] == true {
                                                Vec::new()
                                            } else {
                                                crate::discovery::scan(&platform, None)
                                            };
                                            if let Some(entries) = params["entries"].as_array() {
                                                for path in entries
                                                    .iter()
                                                    .filter_map(Value::as_str)
                                                    .take(256)
                                                {
                                                    for row in crate::discovery::scan(
                                                        &platform,
                                                        Some(path.as_ref()),
                                                    ) {
                                                        if !rows.iter().any(|r| {
                                                            r["installation_id"]
                                                                == row["installation_id"]
                                                        }) {
                                                            rows.push(row);
                                                        }
                                                    }
                                                }
                                            }
                                            Ok(json!(rows))
                                        }
                                        "adapter.install" if import && path.is_none() => {
                                            Err("picker_required")
                                        }
                                        "adapter.install" | "adapter.verify" => {
                                            crate::adapters::acquire_selected(
                                                &platform,
                                                &data,
                                                &agent,
                                                method == "adapter.install",
                                                path.as_deref(),
                                                params.get("asset").filter(|v| !v.is_null()),
                                                &mut progress,
                                            )
                                        }
                                        ipc::REMOVE_ADAPTER => crate::adapters::remove_selected(
                                            &platform,
                                            &data,
                                            &params,
                                            removal.ok_or("unsupported_capability")?,
                                            &cancel,
                                        ),
                                        _ => match platform.picker(&method) {
                                            Ok(Some(file)) => match method.as_str() {
                                                "picker.workspace" => Ok(json!({"path":file})),
                                                "picker.adapter" => {
                                                    let picked = crate::adapters::offline_selection(
                                                        &agent,
                                                        &file,
                                                        !params["asset"].is_null(),
                                                        params["repair_receipt"] == true,
                                                    );
                                                    if picked.is_ok() {
                                                        selection = Some((agent, file));
                                                    }
                                                    picked
                                                }
                                                _ => Ok(json!(crate::discovery::scan(
                                                    &platform,
                                                    Some(&file)
                                                ))),
                                            },
                                            Ok(None) if method == "picker.adapter" => {
                                                Err("no_file_selected")
                                            }
                                            Ok(None) => Err("cancelled"),
                                            Err(_) => Err("picker_failed"),
                                        },
                                    }
                                });
                        let reply = match result {
                            Ok(result) => Frame::Result { id, result },
                            Err(code) => Frame::Error {
                                id,
                                code: code.into(),
                            },
                        };
                        let _ = send.send((reply, selection));
                    });
                    continue;
                }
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
            Frame::Cancel { id } if workers.contains_key(&id) => {
                workers[&id].store(true, Ordering::Relaxed);
                continue;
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
