//! Test-only reference codecs. These vectors do not install vendor runtimes.
use rovewire_core::canonical::sha256_hex;
use rovewire_protocol::exchange::{Exchange, decimal, strict_json};
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../docs/schemas/host-session-r3")
}
fn load(file: &str) -> Value {
    serde_json::from_slice(&fs::read(root().join(file)).unwrap()).unwrap()
}

#[test]
fn all_pinned_versions_and_fields_accounted_for() {
    let index = load("index.json");
    let mut totals = (0, 0);
    let mut unresolved = 0;
    for (name, meta) in index.as_object().unwrap() {
        let bytes = fs::read_to_string(root().join(format!("{name}.json"))).unwrap();
        assert_eq!(
            sha256_hex(bytes.replace("\r\n", "\n").as_bytes()),
            meta["sha256_lf"]
        );
        let graph: Value = serde_json::from_str(&bytes).unwrap();
        let n = graph["roots"].as_array().unwrap().len();
        let mut m = 0;
        for edge in graph["edges"]
            .as_object()
            .unwrap()
            .values()
            .flat_map(|v| v.as_array().unwrap())
        {
            m += 1;
            assert_eq!(edge.as_array().unwrap().len(), 7);
            assert!(edge[5].is_string() && edge[6].is_string());
            if edge[4] == "unresolved" {
                unresolved += 1
            }
        }
        assert_eq!(
            meta["dispositions"]
                .as_object()
                .unwrap()
                .values()
                .map(|v| v.as_u64().unwrap())
                .sum::<u64>(),
            m as u64
        );
        for root in graph["roots"].as_array().unwrap() {
            assert_eq!(root.as_array().unwrap().len(), 4);
        }
        assert_eq!(meta["roots"], n);
        assert_eq!(meta["edges"], m);
        totals.0 += n;
        totals.1 += m;
    }
    assert_eq!(totals, (7301, 49021));
    println!("explicit unresolved edges: {unresolved}");
}
fn decode(host: &str, input: &Value) -> Option<Value> {
    let path = match host {
        "pi" => "/message",
        "dsh" => "/content/0/text",
        "codex" => "/params/input/0/text",
        "claude" => "/message/content/0/text",
        _ => return None,
    };
    let text = input.pointer(path)?.as_str()?;
    if encode(host, text) != *input {
        return None;
    }
    Some(json!({"type":"text","id":"p1","text":text}))
}
fn encode(host: &str, text: &str) -> Value {
    let part = json!({"type":"text","text":text});
    match host {
        "pi" => json!({"type":"prompt","message":text}),
        "dsh" => json!({"sessionId":"d","mode":"queue","content":[part]}),
        "codex" => {
            json!({"method":"turn/start","id":1,"params":{"threadId":"c","input":[{"type":"text","text":text,"text_elements":[]}]}})
        }
        "claude" => {
            json!({"type":"user","session_id":"a","message":{"role":"user","content":[part]},"parent_tool_use_id":null})
        }
        _ => unreachable!(),
    }
}

#[test]
fn text_cross_product_and_reject_unknown_meaning() {
    let fixture = load("dialects.json");
    let dialects = fixture.as_object().unwrap();
    let mut paths = 0;
    for (source, a) in dialects {
        let block = decode(source, &a["text"]).unwrap();
        let mut extra = a["text"].clone();
        extra["profile_override"] = json!({"unknown":true});
        assert!(decode(source, &extra).is_none());
        for (dest, b) in dialects {
            let native = encode(dest, block["text"].as_str().unwrap());
            assert_eq!(native, b["text"]);
            assert_eq!(decode(dest, &native).unwrap(), block);
            paths += 1
        }
    }
    assert_eq!(paths, 16)
}
#[test]
fn usage_basis_and_reversible_counter_names() {
    let fixtures = load("dialects.json");
    for (host, data) in fixtures.as_object().unwrap() {
        let names = match host.as_str() {
            "pi" => [
                "input",
                "output",
                "totalTokens",
                "cacheRead",
                "cacheWrite",
                "",
            ],
            "dsh" => [
                "inputTokens",
                "outputTokens",
                "totalTokens",
                "cacheReadTokens",
                "cacheWriteTokens",
                "reasoningTokens",
            ],
            "codex" => [
                "inputTokens",
                "outputTokens",
                "totalTokens",
                "cachedInputTokens",
                "",
                "reasoningOutputTokens",
            ],
            "claude" => [
                "input_tokens",
                "output_tokens",
                "",
                "cache_read_input_tokens",
                "cache_creation_input_tokens",
                "",
            ],
            _ => unreachable!(),
        };
        let keys = [
            "input",
            "output",
            "total",
            "cache_read",
            "cache_write",
            "reasoning",
        ];
        let mut tokens = json!({});
        let mut inverse = json!({});
        for (alias, key) in names.into_iter().zip(keys) {
            if let Some(count) = data["tokens"].get(alias) {
                tokens[key] = json!(count.as_u64().unwrap().to_string());
                inverse[alias] = json!(decimal(&tokens[key]).unwrap());
            }
        }
        assert_eq!(tokens["output"], "0");
        assert_eq!(inverse, data["tokens"]);
        assert_eq!(tokens.get("total").is_none(), host == "claude");
        assert_eq!(
            data["input_cache"],
            match host.as_str() {
                "codex" => "included",
                "dsh" => "unknown",
                _ => "excluded",
            }
        );
    }
}
#[test]
fn enforce_request_and_reply_boundaries() {
    let mut req = json!({"revision":3,"request_id":"5e5572e4-e8b6-480e-87b8-679375e8394f","op":"sync.pull","target":{"session_id":"s","binding_id":"b"},"body":{"view_id":"v","after":"9223372036854775807","limit":256}});
    let read = |r: &Value| serde_json::from_value::<Exchange>(r.clone()).unwrap();
    let x = read(&req);
    x.validate().unwrap();
    let mut response = x.reply(Ok(
        json!({"view_id":"v","events":[],"latest_cursor":"9223372036854775807","has_more":false}),
    ));
    assert!(x.matches(&response));
    response["error"] = json!({});
    assert!(!x.matches(&response));
    for bad in [json!(7), json!("01"), json!("18446744073709551616")] {
        req["body"]["after"] = bad;
        assert!(read(&req).validate().is_err())
    }
    req["body"]["after"] = json!("0");
    req["body"]["limit"] = json!(257);
    assert!(read(&req).validate().is_err());
    req["body"]["limit"] = json!(1);
    req["body"]["bad"] = json!(true);
    assert!(read(&req).validate().is_err());
    assert!(!strict_json(br#"{"a":{"z":1,"\u007a":2}}"#));
    assert!(!strict_json(br#"{"n":9007199254740992}"#));
}

// Fixture-only input codecs. The source parser reconstructs and compares the
// envelope to prevent a future optional member from disappearing on a write.
#[derive(Clone, Debug, PartialEq)]
enum Part {
    Text(String),
    Image(String, String),
}

fn media_write(host: &str, parts: &[Part]) -> Result<Value, &'static str> {
    let mut blocks = Vec::new();
    if parts.is_empty() {
        return Err("empty");
    }
    for part in parts {
        blocks.push(match part {
            Part::Text(text) => {
                if host == "codex" {
                    json!({"type":"text","text":text,"text_elements":[]})
                } else {
                    json!({"type":"text","text":text})
                }
            }
            Part::Image(mime, data) => match host {
                "dsh" => json!({"type":"image","mediaType":mime,"data":data}),
                "pi" => json!({"type":"image","mimeType":mime,"data":data}),
                "codex" => json!({"type":"image","url":format!("data:{mime};base64,{data}")}),
                "claude" => {
                    json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
                }
                _ => return Err("host"),
            },
        })
    }
    Ok(match host {
        "pi" => {
            let Part::Text(prompt) = &parts[0] else {
                return Err("requires_text");
            };
            if prompt.trim().is_empty()
                || prompt.trim_start().starts_with(['/', '!'])
                || parts[1..].iter().any(|p| !matches!(p, Part::Image(..)))
            {
                return Err("ordering_or_command");
            }
            let mut v = json!({"type":"prompt","message":prompt});
            if blocks.len() > 1 {
                v["images"] = json!(&blocks[1..]);
            }
            v
        }
        "dsh" => json!({"sessionId":"d","mode":"queue","content":blocks}),
        "codex" => json!({"method":"turn/start","id":1,"params":{"threadId":"c","input":blocks}}),
        "claude" => {
            json!({"type":"user","session_id":"a","message":{"role":"user","content":blocks},"parent_tool_use_id":null})
        }
        _ => return Err("host"),
    })
}

fn media_read(host: &str, v: &Value) -> Option<Vec<Part>> {
    let mut parts = Vec::new();
    let blocks: &[Value] = match host {
        "dsh" => v["content"].as_array()?,
        "pi" => {
            parts.push(Part::Text(v["message"].as_str()?.into()));
            v["images"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
        }
        "codex" => v["params"]["input"].as_array()?,
        "claude" => v["message"]["content"].as_array()?,
        _ => return None,
    };
    for b in blocks {
        match b["type"].as_str()? {
            "text" => parts.push(Part::Text(b["text"].as_str()?.into())),
            "image" => {
                let (mime, data) = match host {
                    "pi" => (b["mimeType"].as_str()?, b["data"].as_str()?),
                    "dsh" => (b["mediaType"].as_str()?, b["data"].as_str()?),
                    "claude" => (
                        b["source"]["media_type"].as_str()?,
                        b["source"]["data"].as_str()?,
                    ),
                    "codex" => b["url"]
                        .as_str()?
                        .strip_prefix("data:")?
                        .split_once(";base64,")?,
                    _ => return None,
                };
                if mime != "image/png" || data != PIXEL {
                    return None;
                }
                parts.push(Part::Image(mime.into(), data.into()));
            }
            _ => return None,
        }
    }
    (media_write(host, &parts).ok()? == *v).then_some(parts)
}

const PIXEL: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwqLgEAAJWAXtCQbGjAAAAAElFTkSuQmCC";

#[test]
fn ordered_media_across_four_hosts_and_explicit_refusals() {
    let all = load("dialects.json");
    let hosts = all.as_object().unwrap();
    let text = Part::Text("repeat".into());
    let image = Part::Image("image/png".into(), PIXEL.into());
    for (source, fixture) in hosts {
        let decoded = media_read(source, &fixture["image"]).unwrap();
        assert_eq!(decoded, [text.clone(), image.clone()]);
        for (dest, target) in hosts {
            let encoded = media_write(dest, &decoded).unwrap();
            assert_eq!(encoded, target["image"]);
            assert_eq!(media_read(dest, &encoded).unwrap(), decoded);
        }
        for parts in [
            vec![image.clone()],
            vec![text.clone(), image.clone(), text.clone()],
        ] {
            let Ok(native) = media_write(source, &parts) else {
                assert_eq!(source, "pi");
                continue;
            };
            let decoded = media_read(source, &native).unwrap();
            for dest in hosts.keys() {
                let value = media_write(dest, &decoded);
                if dest == "pi" {
                    assert!(value.is_err())
                } else {
                    assert_eq!(media_read(dest, &value.unwrap()).unwrap(), parts)
                }
            }
        }
    }
    assert!(media_read("codex",&json!({"method":"turn/start","id":1,"params":{"threadId":"c","input":[{"type":"image","url":"https://example.invalid/a"}]}})).is_none());
    assert!(media_write("pi", &[Part::Text("/clear".into())]).is_err());
}
