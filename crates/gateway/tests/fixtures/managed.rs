//! Synthetic managed adapter for the owner and R3 integration tests. No native
//! installation, configuration, model provider or platform shell is involved.
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

fn read(input: &mut impl Read) -> Option<Value> {
    let mut header = [0; 4];
    input.read_exact(&mut header).ok()?;
    let size = u32::from_be_bytes(header) as usize;
    assert!((1..=1024 * 1024).contains(&size));
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).unwrap();
    Some(serde_json::from_slice(&bytes).unwrap())
}

fn send(out: &mut impl Write, value: Value) {
    let bytes = serde_json::to_vec(&value).unwrap();
    out.write_all(&(bytes.len() as u32).to_be_bytes()).unwrap();
    out.write_all(&bytes).unwrap();
    out.flush().unwrap();
}

pub(super) fn serve() {
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    let launch = read(&mut input).unwrap();
    let instance = std::env::args().nth(2).unwrap();
    let agent = launch["agent_id"].as_str().unwrap();
    assert_eq!(launch["host_ref"], format!("{agent}:{instance}"));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let scenario = launch["installation_id"].as_str().unwrap();
    if scenario == "hold-start" {
        let addr = (
            "127.0.0.1",
            launch["listen"]["port"].as_u64().unwrap() as u16,
        );
        let mut signal = std::net::TcpStream::connect(addr).unwrap();
        assert!(read(&mut input).is_none());
        signal.write_all(b"released").unwrap();
        return;
    }
    let profile = profile(launch["host_ref"].as_str().unwrap(), scenario == "legacy");
    let broken = Arc::new(AtomicBool::new(scenario == "wrong-reply"));
    let flag = broken.clone();
    let large = scenario == "large-history";
    let long = scenario == "long-history";
    let stalled = scenario == "stalled-history";
    std::thread::spawn(move || {
        let mut session = json!({
            "large_history":large,"long_history":long,"stalled_history":stalled,
            "mode":{"revision":"m1","mode_id":"plan","source":"effective"},
            "model":{"revision":"r1","provider_id":"fake","model_id":"small","source":"effective",
                "thinking_level":null,"reasoning_effort":null},
            "permissions":{"revision":"p1","preset_id":"ask","live":true,"source":"effective",
                "sandbox":null,"approval_policy":null,"approvals_reviewer":null},
            "pending":[{"interaction_id":"prompt","kind":"approval","state":"open",
                "is_blocking":true,"available_decisions":["allow_once","decline"],
                "prompt":"Apply the proposed edit?","revision":"i1","scope":"once"}]
        });
        for stream in listener.incoming() {
            let mut socket = stream.unwrap();
            let request = read(&mut socket).unwrap();
            assert_eq!(request["token"], "a".repeat(64));
            let command = &request["command"];
            let body = match command["op"].as_str().unwrap() {
                "hello" => json!({
                    "method":"host_exchange","revision":3,"capability":"host_session_v1_r3"
                }),
                "host_exchange" => {
                    let x = &command["exchange"];
                    let mut reply = exchange(x, &profile, &mut session);
                    if flag.load(Ordering::SeqCst) {
                        reply["request_id"] = json!("00000000-0000-4000-8000-000000000002");
                    }
                    reply
                }
                op => panic!("unexpected command {op}"),
            };
            send(&mut socket, json!({"status":"ok","body":body}));
        }
    });
    send(
        &mut output,
        json!({
            "ready":true, "version":"1.0", "port":port, "instance_id":instance,
            "host_ref":launch["host_ref"], "generation":launch["generation"],
            "installation_id":scenario
        }),
    );
    let mut defer_revoke = scenario == "defer-revoke";
    while let Some(x) = read(&mut input) {
        if x["op"] == "stop" {
            send(&mut output, json!({"stopped":true}));
            break;
        }
        assert_eq!(x["host_ref"], launch["host_ref"]);
        assert_eq!(x["generation"], launch["generation"]);
        let response = match x["op"].as_str().unwrap() {
            "host.inventory" if scenario == "bad-inventory" => Value::Null,
            "host.inventory" => json!({"roots":[]}),
            "host.update_grants" => {
                assert!(x.get("agent_id").is_none());
                if defer_revoke {
                    assert_eq!(x["workspaces"], json!([]));
                    defer_revoke = false;
                    send(&mut output, json!({"error":"wait_confirmation"}));
                    continue;
                }
                broken.store(scenario == "bad-probe", Ordering::SeqCst);
                let revision = if scenario == "bad-ack" {
                    json!(999)
                } else {
                    x["grants_revision"].clone()
                };
                json!({
                    "op":x["op"], "host_ref":x["host_ref"], "generation":x["generation"],
                    "grants_revision":revision
                })
            }
            op => panic!("unexpected owner operation {op}"),
        };
        send(&mut output, response);
    }
}

fn profile(host: &str, legacy: bool) -> Value {
    let mut m = super::profile::profile(host, "start");
    m["profile_id"] = json!(host);
    m["native_version"] = json!("1.0");
    m["content"] = json!(["text", "image"]);
    let ops = &mut m["operations"];
    ops["resource.begin"]["kinds"] = json!(["image"]);
    for (op, direction) in [
        ("history.page", "read"),
        ("live.baseline", "read"),
        ("live.pull", "subscribe"),
        ("state.read", "read"),
        ("state.wait", "subscribe"),
        ("model.list", "read"),
        ("model.select", "write"),
        ("reasoning.select", "write"),
        ("mode.list", "read"),
        ("mode.select", "write"),
        ("permission.list", "read"),
        ("permission.select", "write"),
        ("interaction.read", "read"),
        ("interaction.respond", "respond"),
        ("changes.summary", "read"),
        ("changes.diff", "read"),
        ("input.candidates", "read"),
        ("command.invoke", "write"),
        ("session.resume", "write"),
        ("session.rename", "write"),
        ("session.archive", "write"),
        ("context.compact", "write"),
        ("workspace.restore", "write"),
    ] {
        if legacy && op.starts_with("mode.") {
            ops.as_object_mut().unwrap().remove(op);
            continue;
        }
        let spec = &rovewire_protocol::manifest::operations()[op];
        ops[op] = json!({
            "version":1, "enabled":true, "directions":[direction],
            "receipts":spec["receipts"], "modes":[], "kinds":[], "scopes":[],
            "requires":[], "preconditions":[], "placements":[]
        });
        if op.ends_with(".select") {
            ops[op]["scopes"] = json!(["session"]);
        }
        if op.starts_with("state.") {
            ops[op]["kinds"] = json!([
                "session.permissions",
                "session.model",
                "session.interactions"
            ]);
            if !legacy {
                ops[op]["kinds"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("session.mode"));
            }
        }
    }
    ops["permission.select"]["scopes"] = json!(["session_and_host_default", "session"]);
    ops["input.candidates"]["kinds"] = json!(["command"]);
    // Every fixture advertises the wider scope. Only DSH can retain it.
    ops["reasoning.select"]["scopes"] = json!(["session_and_host_default"]);
    if host.starts_with("dsh:") {
        ops["model.select"]["scopes"] = json!(["session_and_host_default"]);
    }
    m
}

fn exchange(x: &Value, profile: &Value, session: &mut Value) -> Value {
    let receipt = json!({"receipt_id":x["request_id"],"state":"completed","effect":"applied"});
    let count = session["pending"].as_array().unwrap().len();
    let summary = json!({
        "count":count,"kinds":if count == 0 {vec![]} else {vec!["approval"]},
        "blocking":count > 0,"claimable":false,"unclaimed":false
    });
    if x.get("if_match").is_some() {
        assert_eq!(x["if_match"]["profile_epoch"], profile["profile_epoch"]);
    }
    if x.get("route").is_some() {
        assert_eq!(x["route"]["workspace_id"], "w");
        assert_eq!(x["route"]["session"], "adapter-binding");
    }
    let result = match x["op"].as_str().unwrap() {
        "host.describe" => json!({"hosts":[profile],"failures":[]}),
        "catalog.list" => json!({
            "workspaces":[{"workspace_id":"w","label":"Workspace"},{"workspace_id":"other","label":"Other"}],
            "sessions":[{"workspace_id":"w","native_handle":"opaque","read_only":false,
                "title":"test","state":"idle","occupancy":"detached_idle",
                "pending_interactions_summary":summary}],
            "has_more":false
        }),
        "session.bind" => json!({
            "receipt":receipt,"session_id":"native","binding_id":"adapter-binding",
            "session":{"workspace_id":"w","native_handle":"opaque","read_only":x["body"]["mode"]=="read",
                "title":"test","state":"idle","occupancy":"detached_idle",
                "pending_interactions_summary":summary},
            "manifest":profile,"head":"0","view_id":"view","persisted":true,"mode":x["body"]["mode"]
        }),
        "session.rename" => json!({"receipt":receipt, "title":x["body"]["title"]}),
        "session.archive" => json!({"receipt":receipt, "archived":x["body"]["archived"]}),
        "context.compact" => json!({"receipt":receipt}),
        "live.baseline" => json!({
            "active":true,"epoch":"epoch","after":"0","turn_id":"t","attempt_id":"a",
            "blocks":[],"pending_interactions_summary":summary,"pending_ids":[],"truncated":false,"gaps":[]
        }),
        "live.pull" => json!({"epoch":"epoch","next":"0","frames":[],"has_more":false}),
        "history.page" if session["stalled_history"] == true => {
            let previous = x["route"]["checkpoint"].as_u64().unwrap_or(0);
            json!({"checkpoint":previous+1, "records":[], "has_more":true})
        }
        "history.page" if session["long_history"] == true => {
            let previous = x["route"]["checkpoint"].as_u64().unwrap_or(0);
            if previous >= 196 {
                json!({"checkpoint":196,"records":[],"has_more":false})
            } else {
                let page = previous + 1;
                let records = (0..50)
                    .map(|n| {
                        let id = format!("turn-{page}-{n}");
                        json!({"key":id,"kind":"turn.changed","entity_id":id,
                        "payload":{"turn_id":id,"status":"completed"}})
                    })
                    .collect::<Vec<_>>();
                json!({"checkpoint":page,"has_more":page<196,"records":records})
            }
        }
        "history.page" => {
            let records = if x["route"]["checkpoint"] == "1" {
                json!([])
            } else if session["large_history"] == true {
                let mut blocks = Vec::new();
                for i in 0..6 {
                    blocks.push(json!({"block_id":format!("text-{i}"),"order":i.to_string(),
                        "kind":"text","revision":"1","availability":"available",
                        "truncated":false,"text":"测".repeat(20000)}));
                }
                for i in 6..15 {
                    blocks.push(json!({"block_id":format!("call-{i}"),"order":i.to_string(),
                        "kind":"tool_execution","revision":"1","availability":"available",
                        "truncated":false,"tool":{"call_id":format!("tool-{i}"),"name":"read",
                            "phase":"end","status":"completed","arguments_state":"available",
                            "arguments":"x".repeat(30000)}}));
                }
                json!([{"key":"large","entity_id":"large","kind":"message.committed",
                    "payload":{"message_id":"large","role":"assistant","blocks":blocks}}])
            } else {
                json!([{"key":"call","kind":"tool.execution","entity_id":"call","payload":{
                    "block_id":"call","order":"0","revision":"1","kind":"tool_execution",
                    "truncated":false,"availability":"available","tool":{
                        "call_id":"call","name":"read","phase":"end","status":"completed",
                        "arguments_state":"available","arguments":"notes.txt","output":"example result"
                    }
                }}])
            };
            json!({"records":records,"checkpoint":"1","has_more":false})
        }
        "state.read" | "state.wait" => {
            // Deliberately report all fields, including those a reader cannot see.
            let mut state = json!({
                "revision":"1","head":"0","profile_epoch":profile["profile_epoch"],
                "occupancy":"managed_active","state":"busy","pending_interactions_summary":summary,
                "controls":{"source":"panel","can_submit":true,"can_cancel":true,
                    "can_steer":true,"can_respond":true,"can_release":true},
                "capabilities":profile,"pending":session["pending"],"permissions":session["permissions"],
                "mode":session["mode"],"model":session["model"],"truncated":false
            });
            if x["op"] == "state.wait" {
                state["reason"] = json!("changed");
            }
            state
        }
        "model.list" => json!({
            "has_more":false, "failures":[],
            "providers":[{"provider_id":"fake","label":"Host","configured":true,"is_default":true}],
            "models":[{"provider_id":"fake","model_id":"group/large","label":"Large",
                "available":true,"efforts":[]}]
        }),
        "model.select" => {
            let scope = &profile["operations"]["model.select"]["scopes"][0];
            assert_eq!(
                x["body"],
                json!({
                    "provider_id":"fake","model_id":"group/large","scope":scope
                })
            );
            assert_eq!(x["if_match"]["entity_revision"], "r1");
            let current = &mut session["model"];
            current["model_id"] = x["body"]["model_id"].clone();
            current["revision"] = json!("r2");
            json!({"receipt":receipt,"current":current,"scope_effect":scope,"revision":"r2"})
        }
        "reasoning.select" => {
            let scope = &profile["operations"]["reasoning.select"]["scopes"][0];
            let current = &mut session["model"];
            assert_eq!(x["body"]["model_id"], current["model_id"]);
            assert_eq!(x["if_match"]["entity_revision"], current["revision"]);
            current["reasoning_effort"] = x["body"]["reasoning_effort"].clone();
            current["revision"] = json!("r3");
            json!({"receipt":receipt,"current":current,"scope_effect":scope,"revision":"r3"})
        }
        "mode.list" => json!({
            "has_more":false, "current":session["mode"],
            "items":[{"id":"build","label":"Build","description":"Edit","selectable":true}]
        }),
        "mode.select" => {
            let mode = &mut session["mode"];
            assert_eq!(x["if_match"]["entity_revision"], mode["revision"]);
            *mode = json!({"revision":"m2","mode_id":"build","source":"effective"});
            json!({"receipt":receipt,"current":mode,"scope_effect":"session","revision":"m2"})
        }
        "permission.list" => json!({
            "has_more":false, "current":session["permissions"], "items":[
                {"id":"ask","label":"Ask","description":"Prompt","selectable":true},
                {"id":"native-full","label":"Full access","description":"Host preset","selectable":true},
                {"id":"admin","label":"Managed","description":"Host locked","selectable":false}
            ]
        }),
        "permission.select" => {
            assert_eq!(x["body"]["selection"], json!({"preset_id":"native-full"}));
            let selected = &mut session["permissions"];
            selected["preset_id"] = x["body"]["selection"]["preset_id"].clone();
            selected["revision"] = json!("p2");
            json!({"receipt":receipt,"current":selected,"scope_effect":"session","revision":"p2"})
        }
        "interaction.read" => json!({"pending":session["pending"]}),
        "interaction.respond" => {
            assert_eq!(
                x["body"],
                json!({
                    "interaction_id":"prompt","revision":"i1","answer":{"decision":"allow_once"}
                })
            );
            assert_eq!(count, 1);
            session["pending"] = json!([]);
            json!({"receipt":receipt})
        }
        "changes.summary" => json!({
            "turn_id":"t","change_id":"c","revision":"1","lifetime":"session",
            "availability":"available","has_more":false,"files":[{"file_id":"f","path":"a","kind":"add"}]
        }),
        "changes.diff" => json!({
            "turn_id":"t","change_id":"c","revision":"1","lifetime":"session",
            "availability":"available","diff":"+example","truncated":false
        }),
        "input.candidates" => json!({
            "items":[{"id":"explain","kind":"command","label":"Explain"}],"has_more":false
        }),
        "command.invoke" => {
            assert_eq!(x["body"], json!({"command_id":"explain","arguments":"a"}));
            json!({"receipt":receipt,"command_id":"explain","text":"native result"})
        }
        "message.submit" => {
            assert_eq!(x["resources"]["shot"]["media_type"], "image/png");
            assert!(
                x["resources"]["shot"]["data"]
                    .as_str()
                    .unwrap()
                    .starts_with("iVBOR")
            );
            json!({"receipt":{"state":"accepted","effect":"admitted","receipt_id":x["request_id"],
                "client_message_id":x["body"]["client_message_id"]}})
        }
        op => panic!("unexpected operation {op}"),
    };
    json!({"revision":3,"op":x["op"],"request_id":x["request_id"],"result":result})
}
