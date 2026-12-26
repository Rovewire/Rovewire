"""Compile the closed records and operation table into standalone R3 schemas."""
import json
import itertools
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TYPES = json.loads((ROOT / 'types.json').read_text())
OPS = json.loads((ROOT / 'operations.json').read_text())
DRAFT = 'https://json-schema.org/draft/2020-12/schema'
LIMITS = dict(hello_bytes=16384, request_bytes=65536, reply_bytes=8388608,
              block_bytes=65536, tool_bytes=32768, baseline_bytes=524288, block_count=256,
              ring_bytes=1048576, ring_count=1024, pending_bytes=524288, pending_count=16,
              queue_bytes=262144, queue_count=256, turn_slots=8, retained_bytes=18874368,
              live_batch_bytes=262144, batch_count=256, history_bytes=7340032, history_count=256,
              transfer_count=2, transfer_bytes=8388608, rpc_count=32, scratch_bytes=33554432,
              watch_count=4, watcher_bytes=1048576, writer_soft=3, writer_hard=4)
PRIMITIVES = {
    'I': dict(type='string', minLength=1, maxLength=256, pattern=r'^[^\x00-\x1f\x7f-\x9f]+$'),
    'D': dict(type='string', pattern='^(0|[1-9][0-9]{0,18})$'),
    'U': dict(type='string', pattern='^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
    'S': dict(type='string'), 'B': dict(type='boolean'),
    'N': dict(type='integer', minimum=0, maximum=9007199254740991),
}
PAYLOADS = {
    'message.committed': 'Message', 'content.started': 'Block', 'content.completed': 'Block',
    'tool.changed': 'Block', 'tool.execution': 'Block', 'tool.result': 'Block',
    'interaction.changed': 'Summary', 'interaction.closed': 'Closed', 'turn.changed': 'Turn',
    'projection.changed': 'Projection', 'changes.updated': 'Change', 'usage.updated': 'Usage',
    'gap.recorded': 'Gap',
}


def split(text, separator):
    level = start = 0
    for pos, char in enumerate(text):
        if char in '({<':
            level += 1
        if char in ')}>':
            level -= 1
        if not level and char == separator:
            yield text[start:pos]
            start = pos + 1
    if text:
        yield text[start:]


def record(properties, optional=()):
    return dict(type='object', properties=properties, additionalProperties=False,
                required=[k for k in properties if k not in optional])


def union(variants):
    if len(variants) == 1:
        return variants[0]
    if all('const' in v for v in variants):
        return dict(enum=[v['const'] for v in variants])
    return dict(oneOf=variants)


def variants(expr):
    item = compile_type(TYPES.get(expr, expr))
    return item.get('oneOf', [item])


def compile_type(expr):
    choices = list(split(expr, '|'))
    if len(choices) > 1:
        return union([compile_type(x) for x in choices])
    parts = list(split(expr, '+'))
    if len(parts) > 1:
        rows = []
        for fields in itertools.product(*(variants(x) for x in parts)):
            row = record({})
            for f in fields:
                row['properties'].update(f['properties'])
                row['required'].extend(f['required'])
            rows.append(row)
        return union(rows)
    if expr.endswith('[]'):
        return dict(type='array', items=compile_type(expr[:-2]))
    if expr.startswith('('):
        return compile_type(expr[1:-1])
    if expr.startswith('{'):
        props, optional = {}, []
        for field in split(expr[1:-1], ','):
            key, _, kind = field.partition(':')
            if key.endswith('?'):
                key = key[:-1]
                optional.append(key)
            rule = compile_type(kind or 'I')
            if key in ('limit', 'max_entries', 'wait_ms', 'timeout_ms', 'max_bytes'):
                top = dict(limit=256, max_entries=64, wait_ms=25000, timeout_ms=25000, max_bytes=7340032)
                rule = dict(type='integer', minimum=int(not key.endswith('_ms')), maximum=top[key])
            if key.endswith('sha256'):
                rule = dict(type='string', pattern='^[a-f0-9]{64}$')
            if kind == 'Part[]':
                rule['minItems'] = 1
            if kind == 'I[]':
                rule['uniqueItems'] = True
            props[key] = rule
        return record(props, optional)
    if expr == 'Map<Op,Feature>':
        return record({op: compile_type('Feature') for op in OPS},
                      [op for op, rule in OPS.items() if rule.get('optional')])
    if expr == 'Map<I,N>':
        return record({k: dict(type='integer', minimum=0, maximum=v) for k, v in LIMITS.items()})
    if expr == 'Map<I,Scalar>':
        return dict(type='object', propertyNames=compile_type('I'), additionalProperties=compile_type('Scalar'))
    if expr in TYPES or expr in PRIMITIVES or expr == 'Original':
        return {'$ref': '#/$defs/' + expr}
    if expr in ('true', 'false', 'null') or expr.isdigit() or expr.startswith('"'):
        return dict(const=json.loads(expr))
    if expr[0].isupper():
        raise ValueError(expr)
    return dict(const=expr)


def definitions():
    defs = {**PRIMITIVES, 'integer': dict(type='integer'), 'number': dict(type='number')}
    for key, expr in TYPES.items():
        if key in ('Event', 'Frame'):
            payloads = PAYLOADS if key == 'Event' else {**PAYLOADS, 'content.delta': 'DeltaText'}
            defs[key] = union([compile_type(expr.replace('kind:I', f'kind:"{k}"').replace('payload:J', 'payload:' + v))
                               for k, v in payloads.items()])
        else:
            defs[key] = compile_type(expr)
    defs['Scalar'] = dict(oneOf=[compile_type(t) for t in ['S', 'B', 'S[]']] + [dict(type='number')])
    defs['Tool']['properties']['exit_code'] = dict(type='integer')
    for k, limit in [('Baseline', 256), ('Message', 256), ('Live', 256), ('Plan', 128)]:
        field = {'Live':'frames', 'Plan':'items'}.get(k, 'blocks')
        defs[k]['properties'][field]['maxItems'] = limit
    defs['Plan']['properties']['items']['minItems'] = 1
    defs['Manifest']['properties']['content']['items'] = dict(enum=['text', 'image', 'file'])
    defs['Original'] = dict(anyOf=[compile_type(o['result']) for o in OPS.values() if o['kind'] in 'LMP'])
    return defs


def request(op, row):
    target = dict(G='{}', H='{host_ref}', W='{host_ref,workspace_id}', B='{session_id,binding_id}')
    rule = compile_type('{method:"host_exchange",revision:3,request_id:U,op:"'+op+'",requires?:I[]}')
    props = rule['properties']
    props.update(target=compile_type(target[row['target']]), body=compile_type(row['body']))
    rule['required'] += ['target', 'body']
    if row['match']:
        extra = {'message.submit': ['attempt_id?', 'turn_id?', 'queue_revision?'],
                 'queue.update': ['attempt_id?', 'turn_id?']}
        if op in ('model.select', 'reasoning.select', 'permission.select'):
            extra[op] = ['attempt_id?', 'turn_id?']
        props['if_match'] = compile_type('{' + ','.join(row['match'] + extra.get(op, [])) + '}')
        rule['required'].append('if_match')
    if op in ('resource.read', 'changes.diff', 'live.pull'):
        props['body']['properties']['max_bytes']['maximum'] = 262144
    return rule


def documents():
    defs = definitions()
    requests, answers = [], []
    for op, row in OPS.items():
        requests.append(request(op, row))
        header = {'revision': {'const': 3}, 'request_id': compile_type('U'), 'op': {'const': op}}
        answers.append(record({**header, 'result': compile_type(row['result'])}))
    answers.append(record({**header, 'op': dict(enum=list(OPS)), 'error': compile_type('Error')}))
    response = compile_type('{status:ok,body:{method:"host_exchange",data:I}}|{status:error,body:{code:I,message:S}}')
    response['oneOf'][0]['properties']['body']['properties']['data'] = {'$ref': '#/$defs/Data'}
    for file, body, types in [
        ('../host-session-r3-request.schema.json', dict(oneOf=requests), defs),
        ('../host-session-r3-response.schema.json', response, {**defs, 'Data': dict(oneOf=answers)}),
        ('manifest.schema.json', compile_type('Manifest'), defs),
        ('records.schema.json', compile_type('Event|Frame'), defs),
    ]:
        # Include only reachable definitions so request validation never pulls in response types.
        used = {}
        def visit(value):
            if isinstance(value, list):
                for entry in value:
                    visit(entry)
            elif isinstance(value, dict):
                if '$ref' in value:
                    key = value['$ref'].split('/')[-1]
                    if key not in used:
                        used[key] = types[key]
                        visit(types[key])
                else:
                    for item in value.values():
                        visit(item)
        visit(body)
        yield ROOT / file, {'$schema': DRAFT, **body, '$defs': used}


if __name__ == '__main__':
    for path, document in documents():
        path.write_text(json.dumps(document, indent=2) + '\n')
