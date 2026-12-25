import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { requestValidator } from '../../apps/desktop/shared/service/request-validation.mjs';
import { stage } from './stage.mjs';

const list = {method:'host_exchange', revision:3, request_id:randomUUID(), op:'mode.list',
  target:{session_id:'s', binding_id:'b'}, body:{limit:1}};
const select = {...list, op:'mode.select', body:{scope:'session', mode_id:'native/team'},
  if_match:{profile_epoch:'epoch', entity_revision:'r1'}};

test('a known operation must retain the trusted runtime decision', () => {
  const api = {registry:{'mode.list':{}, 'mode.select':{}}, validRequest:() => false};
  assert.equal(requestValidator(api), api.validRequest);
  delete api.registry['mode.select'];
  const validate = requestValidator({...api, valid:(form,x) => form.properties.op.const === x.op}, true);
  assert.equal(validate(list), false);
  assert.equal(validate(select), true);
  assert.equal(validate({...list,op:'permission.list'}), false);
  assert.equal(validate({...list,op:'mode.reset'}), false);
});

const integration = process.env.ROVEWIRE_ADAPTER_INTEGRATION;
test('staged and source services validate optional native modes with the pinned common', {
  skip:integration ? false : 'Set ROVEWIRE_ADAPTER_INTEGRATION to the pinned archive',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'rw-mode-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const program = join(root,'program');
  await stage(program,integration);
  const load = path => import(pathToFileURL(join(program,'service',path)));
  const api = await load('common/dist/index.js');
  const packaged = await load('request-validation.mjs');
  for (const validate of [requestValidator(api,true), packaged.requestValidator(api)]) {
    assert.ok(validate(list));
    assert.ok(validate(select));
    assert.ok(validate({...list,op:'permission.list'}));
    for (const bad of [
      {...list, method:'other'}, {...list, revision:4}, {...list, body:{limit:0}},
      {...list, op:'mode.reset'}, {...list,target:{session_id:'s'}},
      {...list, request_id:'not-a-uuid'}, {...list,requires:['a','a']},
      {...select, body:{...select.body,scope:'workspace'}},
      {...select, body:{...select.body,mode_id:''}},
      {...select, body:{...select.body,mode_id:'a'.repeat(257)}},
      {...select, body:{...select.body,selection:{preset_id:'all'}}},
      {...select, if_match:{profile_epoch:'p'}}, {...select, extra:true},
    ]) assert.equal(validate(bad), false);
  }
});
