"""Rebuild the versioned native type graphs from the audit export."""

import argparse
import csv
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--app-server', type=Path, help='Parent of the default and experimental schema exports')
parser.add_argument('audit', nargs='?', type=Path, help='Directory with roots.csv, fields.csv and pinned JSON snapshots')
args = parser.parse_args()
base = args.audit
out = Path(__file__).resolve().parent


def csvrows(name):
    with (base / (name + '.csv')).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.reader(stream))[1:]


configs = {'dsh3': '0.2.2-rc.3',
 'dsh5': '0.2.2-rc.5',
 'pi18': '1.8.0',
 'pi110': '1.10.0',
 'codex141': '0.141.0',
 'codex177': '0.177.3',
 'codex141-exp': '0.141.0+experimental',
 'codex177-exp': '0.177.3+experimental',
 'claude304': '0.3.304',
 'claude346': '0.3.346'}
aliases = {'inputTokens': 'input',
 'outputTokens': 'output',
 'input_tokens': 'input',
 'output_tokens': 'output',
 'totalTokens': 'total',
 'input': 'input',
 'output': 'output',
 'cacheReadTokens': 'cache_read',
 'cacheWriteTokens': 'cache_write',
 'reasoningTokens': 'reasoning',
 'cacheRead': 'cache_read',
 'cacheWrite': 'cache_write',
 'cacheWrite1h': 'cache_write_1h',
 'cachedInputTokens': 'cache_read',
 'cacheWriteInputTokens': 'cache_write',
 'reasoningOutputTokens': 'reasoning',
 'cache_read_input_tokens': 'cache_read',
 'cache_creation_input_tokens': 'cache_write'}
index = json.loads((out / "index.json").read_text())


def classify(node, name, field):
    counters = ('Usage', 'TokenUsage', 'NonNullableUsage', 'BetaUsage',
                'ModelUsage', 'BetaMessageDeltaUsage')
    if (name in counters or 'TokenUsageBreakdown' in node) and field in aliases:
        return 'Usage.tokens.' + aliases[field]
    if field.lower() in ('signature', 'encryptedcontent', 'encrypted_content',
                         'apikey', 'api_key', 'access_token', 'authorization',
                         'auth_token', 'thinkingsignature'):
        return 'restricted'
    return 'unresolved'


def line(v):
    return json.dumps(v, separators=(',', ':'), ensure_ascii=True)

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def publish(name, data):
    if re.search(r'[A-Za-z]:[/\\]|/(?:mnt|home|Users)/|node_modules/', data):
        raise ValueError("machine-specific location in snapshot")
    (out / name).write_text(data, encoding='utf8', newline='\n')

if base:
    roots = csvrows("roots")
    fields = csvrows("fields")
    for rows, key in [(roots, "roots"), (fields, "edges")]:
        if Counter(row[0] for row in rows) != {v: index[v][key] for v in configs}:
            raise ValueError(f"Unexpected {key} inventory")

for ver, version in (configs.items() if base else []):
    nodes = {}
    counts = Counter()
    for v, node, name, kind, key, mode, ref, typ, loc in fields:
        if v != ver:
            continue
        state = classify(node, name, key)
        counts[state] += 1
        entry = nodes.setdefault(node, [])
        presence = {'\u5fc5\u9700': 'required', '\u53ef\u9009': 'optional', '': 'branch'}[mode]
        entry.append([kind, key, presence, ref, state, typ, loc])
    roots_here = [[c, k, n, loc] for v, c, k, n, _, loc in roots if v == ver]
    data = ('{\n"source":' + line(ver) + ',\n"version":' + line(version)
            + ',\n"roots":[\n' + ',\n'.join(map(line, roots_here)) + '\n],\n"edges":{\n'
            + ',\n'.join(line(k) + ':' + line(e) for k, e in nodes.items()) + '\n}\n}\n')
    assert json.loads(data)['edges'] == nodes
    publish(ver + '.json', data)
    index[ver] = dict(version=version, roots=len(roots_here), edges=sum(counts.values()),
                      sha256_lf=digest(data.encode()), dispositions=dict(sorted(counts.items())),
                      source_snapshot_digest=digest((base / (ver + '.json')).read_bytes()))

def native_graph(file, source, version):
    """Walk the actual bundled definitions, including nested v2 and inline unions."""
    raw = file.read_bytes()
    bundle = json.loads(raw)["definitions"]
    definitions = {k: v for k, v in bundle.items() if k != "v2"}
    definitions.update({"v2/" + k: v for k, v in bundle["v2"].items()})
    edges, roots, counts = {}, [], Counter()

    def walk(name, schema, node):
        if not isinstance(schema, dict):
            return
        def child(relation, key, rule, sub, location):
            if isinstance(sub, bool):
                sub = {"type": "any" if sub else "never"}
            ref = sub.get("$ref", "").removeprefix("#/definitions/")
            if ref and ref not in definitions:
                raise ValueError("Unresolved native reference " + ref)
            target = ref or location
            disposition = classify(node, name, key)
            counts[disposition] += 1
            typ = sub.get("type", ref or "union")
            edges.setdefault(node, []).append([relation, key, rule, target, disposition, line(typ), location])
            if not ref:
                walk(name, sub, target)
        for key, sub in schema.get("properties", {}).items():
            child("field", key, "required" if key in schema.get("required", []) else "optional",
                  sub, node + "/properties/" + key)
        for key, relation in [("items", "items"), ("additionalProperties", "index")]:
            if isinstance(schema.get(key), dict):
                child(relation, "", "branch", schema[key], node + "/" + key)
        for key in ["oneOf", "anyOf", "allOf"]:
            for i, item in enumerate(schema.get(key, [])):
                child("and" if key == "allOf" else "or", str(i), "branch", item, f"{node}/{key}/{i}")

    for node, schema in sorted(definitions.items()):
        roots.append(["definition", node, node, "#/definitions/" + node])
        walk(node.split("/")[-1], schema, node)
    data = line(dict(source=source, version=version, roots=roots, edges=edges)) + "\n"
    publish(source + ".json", data)
    index[source] = dict(version=version, roots=len(roots), edges=sum(counts.values()),
                         sha256_lf=digest(data.encode()), dispositions=dict(counts),
                         source_snapshot_digest=digest(raw))


if args.app_server:
    for suffix in ["", "-exp"]:
        version = "0.179.0-alpha.5.1"
        file = args.app_server / ("schema-" + version + suffix) / "codex_app_server_protocol.schemas.json"
        native_graph(file, "codex179" + suffix, version + ("+experimental" if suffix else ""))
if not base and not args.app_server:
    parser.error("supply an audit directory or --app-server")
publish('index.json', json.dumps(index, indent=2)+'\n')
