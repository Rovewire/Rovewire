import './development.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {gateway,repoRoot} from './paths.mjs';
import {localGrants,planMounts,prepareMounts} from '../../apps/desktop/shared/service/workspaces.mjs';

const integration={skip:!process.env.ROVEWIRE_GATEWAY_BIN && 'requires a built Gateway'};
const dir=name=>resolve(repoRoot,name);
const primary=dir('crates/core'),explicit=dir('packages/ui'),other=dir('apps/web');
const input={primary,primary_id:'main',scope:'all',discovered:[other,primary,explicit,dir('missing-workspace')]};

test('Gateway uses stable groups and keeps discovered roots and grants local',integration,()=>{
  const plan=planMounts(gateway,[explicit,explicit],{
    a:input,b:{...input,scope:'existing'},c:{...input,excluded:[dir('apps')]}
  });
  assert.deepEqual(plan.a.map(v=>v.root),[primary,explicit,other]);
  assert.deepEqual(plan.b.map(v=>v.root),[primary,explicit]);
  assert.deepEqual(plan.c,plan.b);
  assert.equal(plan.a[0].id,'main');
  assert.equal(plan.a[1].group,plan.b[1].group);
  assert.equal(localGrants(plan.b,'peer')[plan.a[2].id],undefined);
  assert.deepEqual(localGrants(plan.a,'peer').main.write,['peer']);
  assert.throws(()=>planMounts(gateway,[dir('missing-workspace')],{a:input}));
});

test('an unavailable host and an offline drive do not mask a healthy installation',integration,async()=>{
  const failed=[];
  const config=host=>{
    if(host==='broken') throw Error('invalid profile');
    return {workspace:primary};
  };
  const plan=await prepareMounts({broken:{},pi:{}},config,'peer',
    {scopes:{},roots:[dir('missing-workspace'),explicit]},h=>failed.push(h));
  assert.deepEqual(failed,['broken']);
  assert.deepEqual(Object.keys(plan),['pi']);
  assert.deepEqual(plan.pi.map(v=>v.root),[primary,explicit]);
});
