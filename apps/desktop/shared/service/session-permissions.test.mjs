import test from 'node:test';
import assert from 'node:assert/strict';
import { layout } from './layout.mjs';
import { resolve } from 'node:path';
layout.uiPackageDir = resolve(import.meta.dirname, '../../../../packages/ui');
const { SessionHub } = await import('./session-hub.mjs');

for (const [host, id] of Object.entries({
  codex:'workspace-write', dsh:'default', 'claude-code':'acceptEdits', antigravity:'request-review',
})) {
  test(host + ' shield reflects the native directory and submits the session revision', async () => {
    const current = { live:true, revision:'r1', ...(host === 'dsh' ? {current:id} : {preset_id:id}) };
    const items = [{ id, selectable:true }, { id:'restricted', selectable:false }];
    const hub = new SessionHub({call:async op => {
      assert.equal(op, 'permission.list');
      return {current, items};
    }});
    const operations = { 'message.submit':{}, 'model.select':{scopes:[]}, 'permission.select':{scopes:['session']} };
    const entry = { host, target:{}, features:new Set(), historyWindow:{records:[]},
      state:{ controls:{}, capabilities:{operations}, permissions:current, pending_interactions_summary:{kinds:[]} } };
    hub.sessions.set('session', entry);
    const expected = {current:id, live:true, items};
    assert.deepEqual((await hub.directory('session','permissions',{})).result.value, expected);
    assert.deepEqual(hub.snapshot(entry).permissions, expected);
    hub.write = (...args) => args;
    assert.deepEqual(await hub.directory('session','permissions',{action:'select',confirm:true,id,requestId:'req'}),
      [entry,'permission.select',{scope:'session',selection:{preset_id:id}},'req',{entity_revision:'r1'}]);
  });
}
