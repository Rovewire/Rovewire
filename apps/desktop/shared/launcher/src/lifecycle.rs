use crate::{
    adapters::CacheFileOp,
    ipc::{self, Frame, Session},
    layout::Layout,
    platform::{DesktopPlatform, Instance, OwnedService, WindowLaunch, WindowWake},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    path::{Path, PathBuf},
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
    let mut window: Option<WindowWake<'_>> = None;
    let mut offline = HashMap::<String, PathBuf>::new();
    let mut workers = HashMap::<String, Arc<AtomicBool>>::new();
    let (send, recv) = mpsc::sync_channel::<(Frame, Option<(String, PathBuf)>)>(16);
    loop {
        // The pipe stays on its owning thread. While native calls run, wait
        // for progress or completion without blocking input from another agent.
        if !workers.is_empty() {
            child.poll_window()?;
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
        let frame = child.receive(window.is_none(), &mut || {
            if let Some(wake) = &window {
                wake();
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
                if window.is_some() && session.supports_worker(&method) {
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
                    let resources = layout.resources();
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
                                            Ok(scan_installations(&params, |path| {
                                                crate::discovery::scan(&platform, path)
                                            }))
                                        }
                                        "adapter.install" if import && path.is_none() => {
                                            Err("picker_required")
                                        }
                                        "adapter.install" | "adapter.verify"
                                            if params.get("bundled").is_some()
                                                || params.get("index_sha256").is_some() =>
                                        {
                                            crate::adapters::acquire_bundled(
                                                &platform,
                                                &resources,
                                                &data,
                                                &params,
                                                method == "adapter.install",
                                            )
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
                match start_window(platform, &mut child, layout, &mut window, &method, params) {
                    Ok(result) => (Frame::Result { id, result }, method == "service.shutdown"),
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

fn scan_installations(params: &Value, scan: impl Fn(Option<&Path>) -> Vec<Value>) -> Value {
    let mut rows = if params["only"] == true {
        Vec::new()
    } else {
        scan(None)
    };
    let Some(entries) = params["entries"].as_array() else {
        return Value::Array(rows);
    };
    for path in entries.iter().filter_map(Value::as_str).take(256) {
        for row in scan(Some(Path::new(path))) {
            let Some(current) = rows
                .iter_mut()
                .find(|r| r["installation_id"] == row["installation_id"])
            else {
                rows.push(row);
                continue;
            };
            // A stable alias can point to a manually pinned Qoder release
            // today and a different file tomorrow. Keep the first validated
            // manual row intact, including its launch and display paths.
            if current["manual"] == false
                && row["manual"] == true
                && current["agent_id"] == row["agent_id"]
                && current["file_identity"] == row["file_identity"]
            {
                *current = row;
            }
        }
    }
    Value::Array(rows)
}

/// A fresh window gets its data connection from the launcher. Neither the
/// service nor a session can supply an executable, a pipe path, or a URI.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    instance: String,
    revision: u32,
}

fn ready(params: Value) -> Result<Ready, &'static str> {
    let data: Ready = serde_json::from_value(params).map_err(|_| "invalid_request")?;
    if data.revision != 3
        || data.instance.len() != 36
        || !data.instance.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
    {
        return Err("invalid_request");
    }
    Ok(data)
}

fn start_window<'a, P: DesktopPlatform>(
    platform: &'a P,
    child: &mut P::Service,
    layout: &Layout,
    window: &mut Option<WindowWake<'a>>,
    method: &str,
    params: Value,
) -> Result<Value, &'static str> {
    match method {
        "service.ready" if window.is_some() => Err("already_ready"),
        "service.ready" => {
            let status = ready(params)?;
            let launch = WindowLaunch {
                endpoint: ipc::random_hex().map_err(|_| "window_failed")?,
                ticket: ipc::random_hex().map_err(|_| "window_failed")?,
            };
            *window = Some(
                platform
                    .open_window(layout, child, &launch)
                    .map_err(|_| "window_failed")?,
            );
            Ok(json!({"instance":status.instance,"revision":3,
                "endpoint":launch.endpoint,"ticket":launch.ticket}))
        }
        "service.shutdown" => {
            let id = if params.is_null() || params == json!({}) {
                None
            } else if params.as_object().is_some_and(|fields| fields.len() == 1) {
                Some(params["id"].as_str().ok_or("invalid_request")?)
            } else {
                return Err("invalid_request");
            };
            if !child.accepts_shutdown(id) {
                return Err("invalid_request");
            }
            Ok(json!({}))
        }
        _ => Err("unsupported_capability"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALIAS: &str = r"C:\profile\.qoder\bin\qodercli\qodercli.exe";
    const PIN: &str = r"C:\profile\.qoder\bin\qodercli\qodercli-1.2.9.exe";

    fn qoder(path: &str, file: u128, manual: bool) -> Value {
        let file = format!("{file:032x}");
        json!({
            "agent_id": "qoder",
            "installation_id": format!("qoder-0000000000000001-{file}"),
            "file_identity": {"volume": "0000000000000001", "file": file},
            "entry_path": path, "display_path": path, "manual": manual,
            "kind": "native", "sources": ["path"]
        })
    }

    #[test]
    fn qoder_numbered_pin_survives_rescan_and_alias_retargeting() {
        let pin = qoder(PIN, 1, true);
        let rescan = |entries: Value, active| {
            scan_installations(&json!({"entries": entries}), |selected| match selected {
                None => vec![qoder(ALIAS, active, false)],
                Some(path) => {
                    assert_eq!(path, Path::new(PIN));
                    vec![pin.clone()]
                }
            })
        };
        let rows = rescan(json!([PIN]), 1);
        assert_eq!(rows, json!([pin]));

        // The service remembers the returned entry for the next scan.
        let updated = rescan(json!([rows[0]["entry_path"]]), 2);
        assert_eq!(updated, json!([qoder(ALIAS, 2, false), pin]));
    }

    #[test]
    fn explicit_revalidation_uses_only_the_first_validated_path_per_installation() {
        let params = json!({"only": true, "entries": [PIN, PIN, ALIAS]});
        let rows = scan_installations(&params, |selected| {
            let path = selected.expect("revalidation must not run automatic discovery");
            vec![qoder(path.to_str().unwrap(), 1, true)]
        });
        assert_eq!(rows, json!([qoder(PIN, 1, true)]));
    }

    #[test]
    fn a_conflicting_agent_or_file_identity_cannot_override_an_installation() {
        let automatic = qoder(ALIAS, 1, false);
        let mut wrong_agent = qoder(PIN, 1, true);
        wrong_agent["agent_id"] = json!("cursor");
        let mut wrong_file = qoder(PIN, 2, true);
        wrong_file["installation_id"] = automatic["installation_id"].clone();
        for conflict in [wrong_agent, wrong_file] {
            let rows = scan_installations(&json!({"entries": [PIN]}), |selected| match selected {
                None => vec![automatic.clone()],
                Some(_) => vec![conflict.clone()],
            });
            assert_eq!(rows, json!([automatic]));
        }
    }

    #[test]
    fn rejected_pin_cannot_replace_an_alias_or_use_it_for_revalidation() {
        for only in [false, true] {
            let params = json!({"only": only, "entries": [PIN]});
            let rows = scan_installations(&params, |selected| match selected {
                None => vec![qoder(ALIAS, 1, false)],
                Some(_) => Vec::new(),
            });
            if only {
                assert_eq!(rows, json!([]));
            } else {
                assert_eq!(rows, json!([qoder(ALIAS, 1, false)]));
            }
        }
    }
}
