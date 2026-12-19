"""Synthetic transport examples, never native qualification evidence."""
import json
from schema import ROOT, documents, OPS
UUID = '00000000-0000-4000-8000-000000000001'


def example(s, doc):
    if '$ref' in s:
        key = s['$ref'].split('/')[-1]
        if key in ('U', 'D', 'I'):
            return {'U': UUID, 'D':'0', 'I':'x'}[key]
        return example(doc['$defs'][key], doc)
    if 'oneOf' in s:
        return example(s['oneOf'][0], doc)
    if 'const' in s:
        return s['const']
    if 'enum' in s:
        return s['enum'][0]
    if s['type'] == 'object':
        return {k:example(s['properties'][k], doc) for k in s['required']}
    if s['type'] == 'array':
        return [example(s['items'],doc) for _ in range(s.get('minItems',0))]
    if s.get('pattern'):
        return '0'*64
    return dict(string='text', boolean=False, integer=s.get('minimum', 0))[s['type']]


def examples():
    (_, req), (_, res), *_ = documents()
    for rule, answer in zip(req['oneOf'],res['$defs']['Data']['oneOf']):
        x = example(rule, req)
        y = example(answer, res)
        op, body, result = x['op'], x['body'], y['result']
        if 'scope' in body:
            body['scope'] = result['scope_effect'] = 'session'
        if op == 'queue.update':
            body['action'] = 'remove'
        if 'preview' in body:
            body['preview'] = True
        if op == 'history.revert':
            body['anchor'].update(kind='turn', boundary='before')
        if op == 'session.clone':
            body['anchor'].update(kind='head', boundary='at-head')
        if 'receipt' in result:
            r = result['receipt']
            r['state'] = OPS[op]['receipts'][0]
            if r['state'] == 'completed':
                r['effect'] = 'applied'
            if op == 'attempt.cancel':
                r.update(attempt_id='x',turn_id='x')
            if op == 'session.release':
                r['evidence'] = dict(kind='process_exit',entity_id='x',revision='x')
                result['occupancy']='detached_idle'
            if op == 'message.submit':
                r.update(client_message_id='x',attempt_id='x',turn_id='x')
        yield dict(request=x, data=y)


if __name__ == '__main__':
    (ROOT/'contract-fixtures.json').write_text(json.dumps(list(examples()),indent=2)+'\n')
