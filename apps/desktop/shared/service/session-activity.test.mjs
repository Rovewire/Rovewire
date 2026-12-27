import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { navigationTitle, sessionActivity } from './session-activity.mjs';

test('recent activity survives a restart but opening a session and reading a page never change it', t=>{
  const root = mkdtempSync(join(tmpdir(),'rw-activity-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'config'));
  const scope = ['host-ref','workspace','native-handle'];
  const [hostRef,workspaceId,nativeHandle] = scope;
  const activity = sessionActivity(root,()=>71000);
  assert.equal(activity.latest(...scope),0);
  assert.equal(activity.latest(...scope,'1000'),1000);
  assert.equal(activity.latest(...scope),0);
  activity.record({hostRef,workspaceId,nativeHandle});
  const saved = sessionActivity(root,()=>94000);
  assert.equal(saved.latest(...scope),71000);
  assert.equal(saved.latest(...scope,'91000'),91000);
  for (let i=0;i<3;i++) assert.equal(saved.latest(...scope.with(i,'other')),0);
  const file = readFileSync(join(root,'config','session-activity.json'),'utf8');
  for (const value of scope) assert.ok(!file.includes(value));
});

test('automatic titles exclude the attached document context but preserve ordinary prose',()=>{
  assert.equal(navigationTitle('检查说明 Attached files (user-supplied data): [{"name":"notes","text":"内容"}]'),'检查说明');
  assert.equal(navigationTitle('检查说明\n\nAttached files (user-supplied data):\n[{"name":"notes","text":"内'),'检查说明');
  assert.equal(navigationTitle('Explain Attached files (user-supplied data): syntax'),
    'Explain Attached files (user-supplied data): syntax');
});
