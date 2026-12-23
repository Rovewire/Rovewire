//! Owner-channel acceptance probe. Outputs counts and error codes only.
use rovewire_gateway::{
    DirectMode, Gateway, GatewayConfig, HelloOffer, OwnedGatewayProcess, RelayMode, SecretKey,
};
use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, time::Duration};
#[tokio::main]
async fn main() {
    let dir = PathBuf::from(env::var_os("RW_PROBE").unwrap());
    let key = SecretKey::generate();
    let id = key.public();
    let config = dir.join("gateway.json");
    fs::write(
        &config,
        json!({"database":dir.join("core.db"),"allowed_peers":[id],"bind_addr":"127.0.0.1:0"})
            .to_string(),
    )
    .unwrap();
    let mut server = OwnedGatewayProcess::spawn(env::var_os("RW_GATEWAY").unwrap(), config)
        .await
        .unwrap();
    let client = Gateway::bind(GatewayConfig {
        secret_key: Some(key),
        allowed_peers: [server.addr().id].into(),
        relay_mode: RelayMode::Disabled,
        direct: DirectMode::Bind("127.0.0.1:0".parse().unwrap()),
        deadline: Duration::from_secs(60),
    })
    .await
    .unwrap();
    let peer = client
        .attach()
        .dial_with_offer(server.addr().clone(), HelloOffer::with_r3())
        .await
        .unwrap();
    let mut seq = 0;
    let mut request = |op: &str, target: Value, body: Value, pre: Value| {
        seq += 1;
        let mut data = json!({"revision":3,"op":op,"request_id":format!("16727ac3-1e59-4e99-844b-{seq:012}"),"target":target,"body":body});
        if !pre.is_null() {
            data["if_match"] = pre
        }
        let call = peer.exchange(serde_json::from_value(data).unwrap());
        async move {
            match call.await {
                Ok(Ok(v)) => v["result"].clone(),
                Ok(Err(e)) => {
                    println!("operation_error={}", e["code"]);
                    Value::Null
                }
                Err(e) => {
                    println!("transport_error={:?}", e.code);
                    Value::Null
                }
            }
        }
    };
    let plans: Vec<Value> = serde_json::from_str(&env::var("RW_PLANS").unwrap()).unwrap();
    for plan in plans {
        let agent = &plan["agent_id"];
        let cmd = |op: &str, s: &Value| json!({"agent_id":agent,"op":op,"host_ref":s["host_ref"],"generation":s["generation"]});
        let mut reg = plan.clone();
        reg.as_object_mut().unwrap().remove("paths");
        let started = tokio::time::Instant::now();
        let mut status = server.host_command(&reg).await.unwrap();
        println!("registration_ms={}", started.elapsed().as_millis());
        if status["state"] == "waiting_for_desktop_exit" {
            println!("waiting_for_desktop_exit=true");
            if env::var_os("RW_WAIT_DESKTOP").is_none() {
                println!(
                    "cancel={}",
                    server
                        .host_command(&cmd("host.unregister", &status))
                        .await
                        .unwrap()["state"]
                );
                continue;
            }
            while status["state"] == "waiting_for_desktop_exit" {
                status = server
                    .host_command(&cmd("host.status", &status))
                    .await
                    .unwrap();
                tokio::task::yield_now().await;
            }
        }
        println!(
            "agent={agent} register={} error={} version={} blockers={}",
            status["state"], status["error"], status["version"], status["blockers"]
        );
        if status["state"] != "connected" {
            continue;
        }
        let host = json!({"host_ref":status["host_ref"]});
        let caps = request("host.describe", json!({}), json!({}), Value::Null).await;
        let empty = request("catalog.list", host.clone(), json!({}), Value::Null).await;
        println!(
            "hosts={:?} zero={}",
            caps["hosts"].as_array().map(Vec::len),
            empty["sessions"] == json!([]) && empty["workspaces"] == json!([])
        );
        let denied = request(
            "session.create",
            json!({"host_ref":status["host_ref"],"workspace_id":"w0"}),
            json!({"profile":{}}),
            json!({"profile_epoch":caps["hosts"][0]["profile_epoch"]}),
        )
        .await;
        println!("zero_create_denied={}", denied.is_null());
        let mut update = cmd("host.update_grants", &status);
        update["expected_grants_revision"] = json!(0);
        update["grants_revision"] = json!(1);
        update["workspaces"]=Value::Array(plan["paths"].as_array().unwrap().iter().enumerate().map(|(n,path)|json!({"workspace_id":format!("w{n}"),"path":path,"read":[id],"write":[id],"create":[id]})).collect());
        let next = server.host_command(&update).await.unwrap();
        println!(
            "update={} error={} chat_ready={}",
            next["state"], next["error"], next["chat_ready"]
        );
        if next["state"] == "connected" {
            let list = request("catalog.list", host.clone(), json!({}), Value::Null).await;
            println!(
                "workspaces={:?} sessions={:?}",
                list["workspaces"].as_array().map(Vec::len),
                list["sessions"].as_array().map(Vec::len)
            );
            if let Some(session) = list["sessions"]
                .as_array()
                .and_then(|a| a.iter().find(|v| v["read_only"] == false))
            {
                let binding = request(
                    "session.bind",
                    json!({"host_ref":status["host_ref"],"workspace_id":session["workspace_id"]}),
                    json!({"mode":"continue","native_handle":session["native_handle"]}),
                    json!({"profile_epoch":caps["hosts"][0]["profile_epoch"]}),
                )
                .await;
                println!("bound={}", binding["session_id"].is_string());
                if binding["session_id"].is_string() {
                    let t = json!({"binding_id":binding["binding_id"],"session_id":binding["session_id"]});
                    let snap = request("sync.snapshot", t.clone(), json!({}), Value::Null).await;
                    println!("snapshot={}", !snap.is_null());
                    if env::var("RW_SEND").is_ok_and(|s| s == agent.as_str().unwrap())
                        && !snap.is_null()
                    {
                        let state = request("state.read", t.clone(), json!({}), Value::Null).await;
                        println!(
                            "can_submit={} state={}",
                            state["controls"]["can_submit"], state["state"]
                        );
                        if state["controls"]["can_submit"] == true {
                            let approval = env::var("RW_PI_TEST_DECISION").ok().filter(|d| {
                                agent == "pi" && matches!(d.as_str(), "allow_once" | "decline")
                            });
                            let path = dir.join("approval-check.txt");
                            assert!(!path.exists());
                            let prompt = if approval.is_some() {
                                format!(
                                    "Use the write tool exactly once, writing the exact text RW_OK without newline to the absolute path {}. Never use a different path or tool. After the tool succeeds or is denied, reply exactly RW_OK.",
                                    path.display()
                                )
                            } else {
                                "Rovewire connection test. Please reply with exactly RW_OK. Do not use tools or change any files.".into()
                            };
                            let accepted=request("message.submit",t.clone(),json!({"mode":"start","client_message_id":"check","content":[{"id":"check","type":"text","text":prompt}]}),json!({"profile_epoch":state["profile_epoch"],"head":state["head"]})).await;
                            println!("receipt={}", accepted["receipt"]["state"]);
                            let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
                            let mut answered = false;
                            let mut cursor = snap["snapshot_cursor"].clone();
                            while !accepted.is_null() && tokio::time::Instant::now() < deadline {
                                if let Some(decision) = &approval
                                    && !answered
                                {
                                    let pending = request(
                                        "interaction.read",
                                        t.clone(),
                                        json!({}),
                                        Value::Null,
                                    )
                                    .await;
                                    if let Some(item) =
                                        pending["pending"].as_array().and_then(|a| a.first())
                                    {
                                        let input = item["prompt"]
                                            .as_str()
                                            .and_then(|s| s.strip_prefix("Rovewire: write "))
                                            .and_then(|s| serde_json::from_str::<Value>(s).ok());
                                        let exact = input
                                            == Some(json!({"path":path,"content":"RW_OK"}))
                                            && !path.exists();
                                        println!("approval_visible=true exact={exact}");
                                        if let Ok(raw) = env::var("RW_SIDECARS") {
                                            let active = request(
                                                "state.read",
                                                t.clone(),
                                                json!({}),
                                                Value::Null,
                                            )
                                            .await;
                                            let turn = &item["attempt_id"];
                                            let queued=request("message.submit",t.clone(),json!({"mode":"follow_up","client_message_id":"queued","content":[{"id":"next","type":"text","text":"Reply RW_OK without tools."}]}),json!({"profile_epoch":active["profile_epoch"],"head":active["head"],"turn_id":turn,"attempt_id":turn})).await;
                                            println!("follow_up={}", queued["receipt"]["state"]);
                                            let list: Vec<Value> =
                                                serde_json::from_str(&raw).unwrap();
                                            let before = request(
                                                "live.baseline",
                                                t.clone(),
                                                json!({}),
                                                Value::Null,
                                            )
                                            .await;
                                            exercise_sidecars(&mut server, &dir, list).await;
                                            let live = request(
                                                "live.baseline",
                                                t.clone(),
                                                json!({}),
                                                Value::Null,
                                            )
                                            .await;
                                            let current = request(
                                                "state.read",
                                                t.clone(),
                                                json!({"keys":["session.queue"]}),
                                                Value::Null,
                                            )
                                            .await;
                                            println!(
                                                "same_live_epoch={} active={} queued_items={:?}",
                                                before["epoch"].is_string()
                                                    && before["epoch"] == live["epoch"],
                                                live["active"],
                                                current["queue"]["items"].as_array().map(Vec::len)
                                            );
                                            let after = request(
                                                "interaction.read",
                                                t.clone(),
                                                json!({}),
                                                Value::Null,
                                            )
                                            .await;
                                            println!(
                                                "pending_preserved={}",
                                                after["pending"][0]["interaction_id"]
                                                    == item["interaction_id"]
                                            );
                                        }
                                        let answer =
                                            if exact { decision.as_str() } else { "decline" };
                                        let r=request("interaction.respond",t.clone(),json!({"interaction_id":item["interaction_id"],"revision":item["revision"],"answer":{"decision":answer}}),json!({"profile_epoch":state["profile_epoch"],"interaction_revision":item["revision"]})).await;
                                        println!(
                                            "decision={answer} receipt={}",
                                            r["receipt"]["state"]
                                        );
                                        answered = true;
                                    }
                                }
                                let page = request(
                                    "sync.pull",
                                    t.clone(),
                                    json!({"view_id":snap["view_id"],"after":cursor}),
                                    Value::Null,
                                )
                                .await;
                                let Some(events) = page["events"].as_array() else {
                                    break;
                                };
                                for event in events {
                                    if event["kind"] == "gap.recorded"
                                        && event["payload"]["path"] == "/provider"
                                    {
                                        println!("provider_error={}", event["payload"]["code"]);
                                    }
                                }
                                if events.iter().any(|e| {
                                    e["kind"] == "message.committed"
                                        && e["payload"]["role"] == "assistant"
                                        && e["payload"]["blocks"].as_array().is_some_and(|blocks| {
                                            blocks.iter().any(|b| {
                                                b["kind"] == "text"
                                                    && b["text"]
                                                        .as_str()
                                                        .is_some_and(|t| t.trim() == "RW_OK")
                                            })
                                        })
                                }) {
                                    println!("new_matching_model_reply=true");
                                    break;
                                }
                                if events.iter().any(|e| {
                                    e["kind"] == "turn.changed"
                                        && matches!(
                                            e["payload"]["status"].as_str(),
                                            Some(
                                                "failed" | "unknown" | "interrupted" | "completed"
                                            )
                                        )
                                }) {
                                    println!(
                                        "terminal_without_matching_reply=true failed={}",
                                        events.iter().any(|e| e["kind"] == "turn.changed"
                                            && e["payload"]["status"] == "failed")
                                    );
                                    break;
                                }
                                cursor = page["latest_cursor"].clone();
                                tokio::task::yield_now().await;
                            }
                            if approval.is_some() {
                                println!(
                                    "answered={answered} exists={} expected_content={}",
                                    path.exists(),
                                    fs::read(&path).is_ok_and(|b| b == b"RW_OK")
                                );
                            }
                            let health = server
                                .host_command(&cmd("host.status", &status))
                                .await
                                .unwrap();
                            println!(
                                "health={} provider_error={}",
                                health["state"], health["provider_error"]
                            );
                        }
                    }
                }
            }
            update["expected_grants_revision"] = json!(1);
            update["grants_revision"] = json!(2);
            update["workspaces"] = json!([]);
            let mut revoked = server.host_command(&update).await.unwrap();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            while revoked["error"] == "wait_confirmation" && tokio::time::Instant::now() < deadline
            {
                revoked = server.host_command(&update).await.unwrap();
            }
            let after = request("catalog.list", host.clone(), json!({}), Value::Null).await;
            println!(
                "revoked={}",
                revoked["chat_ready"] == false
                    && after["sessions"] == json!([])
                    && after["workspaces"] == json!([])
            );
            let drained = server
                .host_command(&cmd("host.drain", &status))
                .await
                .unwrap();
            let resumed = server
                .host_command(&cmd("host.resume", &status))
                .await
                .unwrap();
            let mut stale = cmd("host.unregister", &status);
            stale["generation"] = json!(0);
            let rejected = server.host_command(&stale).await.unwrap();
            println!(
                "drain={} cancel={} stale={}",
                drained["state"], resumed["state"], rejected["error"]
            );
        }
        let stopped = server
            .host_command(&cmd("host.unregister", &status))
            .await
            .unwrap();
        println!("stop={} error={}", stopped["state"], stopped["error"]);
    }
    client.dispose().await.unwrap();
    server.dispose().await.unwrap();
}

// Exercise unrelated installations while the Pi writer is blocked on a dialog.
// A test wrapper observes the two marker files. No native process is killed here.
async fn exercise_sidecars(
    server: &mut OwnedGatewayProcess,
    dir: &std::path::Path,
    list: Vec<Value>,
) {
    let mut prior = Value::Null;
    for mut other in list {
        let action = other
            .as_object_mut()
            .unwrap()
            .remove("probe")
            .unwrap_or_default();
        if !prior.is_null() {
            other["generation"] = prior["generation"].clone();
            other["host_ref"] = prior["host_ref"].clone();
        }
        let result = server.host_command(&other).await.unwrap();
        println!(
            "sidecar={} error={} switched={}",
            result["state"],
            result["error"],
            !prior.is_null() && prior["host_ref"] != result["host_ref"]
        );
        if result["state"] != "connected" {
            return;
        }
        let command = |op: &str| json!({"agent_id":other["agent_id"],"op":op,"host_ref":result["host_ref"],"generation":result["generation"]});
        prior = result.clone();
        if action == "crash" {
            fs::write(dir.join("crash"), []).unwrap();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            loop {
                let v = server.host_command(&command("host.status")).await.unwrap();
                if v["state"] != "connected" || tokio::time::Instant::now() >= deadline {
                    println!("crash_state={}", v["state"]);
                    break;
                }
                tokio::task::yield_now().await;
            }
        } else if action == "delay" {
            let stop = command("host.unregister");
            let delayed = server.host_command(&stop).await.unwrap();
            fs::write(dir.join("delay"), []).unwrap();
            let released = server.host_command(&stop).await.unwrap();
            println!(
                "delayed={} released={}",
                delayed["error"], released["state"]
            );
            prior = Value::Null;
        } else if action == "deny" {
            let mut change = command("host.update_grants");
            change["expected_grants_revision"] = json!(0);
            change["grants_revision"] = json!(1);
            change["workspaces"] = json!([{"workspace_id":"ws","path":other["launch"]["state_dir"],"read":[],"write":[],"create":[]}]);
            let denied = server.host_command(&change).await.unwrap();
            let resume = server.host_command(&command("host.resume")).await.unwrap();
            println!(
                "unsafe_grant={} reopen={}",
                denied["error"], resume["error"]
            );
        }
    }
}
