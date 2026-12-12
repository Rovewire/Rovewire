"""Rebuild the versioned native type graphs from the audit export."""

import argparse
import csv
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('audit', type=Path, help='Directory with roots.csv, fields.csv and pinned JSON snapshots')
base = parser.parse_args().audit
out = Path(__file__).resolve().parent


def csvrows(name):
    with (base / (name + '.csv')).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.reader(stream))[1:]


roots = csvrows('roots')
fields = csvrows('fields')
if (len(roots), len(fields)) != (5461, 38178):
    raise ValueError('Unexpected version inventory')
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
index = {}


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

for ver, version in configs.items():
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
publish('index.json', json.dumps(index,indent=2)+'\n')
