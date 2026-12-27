import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { deviceProfile, deviceInfo, matchesProof, newInvite, proof, reconnect } from './lan-trust.mjs';
import { lanInterfaces, onLink } from './lan-discovery.mjs';

test('LAN identity survives launch, stays separate from grants and fails closed on replacement', t => {
  const root = mkdtempSync(join(tmpdir(),'rw-lan-trust-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const current = deviceProfile(root, '书房电脑');
  const secret = current.init();
  assert.equal(Buffer.from(secret, 'base64').length, 32);
  assert.match(current.local.id,/^[0-9a-f]{64}$/);
  const other = {id:'a'.repeat(64), name:'Office', platform:'win32'};
  current.save(other);
  const next = deviceProfile(root, '新设备名');
  assert.equal(next.local.id, current.local.id);
  assert.deepEqual(next.peer, other);
  assert.equal(next.init(), secret);
  const key = join(root,'config','lan-device.pk8');
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(root,'config','lan-peer.json'),'utf8').includes(secret));
  next.save(null);
  assert.equal(deviceProfile(root).peer,null);
  writeFileSync(key,'invalid');
  assert.throws(()=>deviceProfile(root));
});

test('an invite uses a 16-character case-sensitive code with a three-minute lifetime', () => {
  const first = newInvite(5000);
  assert.equal(first.expiresAt,185000);
  assert.match(first.code,/^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[a-zA-Z0-9]{16}$/);
  const ids = ['b'.repeat(64),'c'.repeat(64)], request = randomUUID();
  const args = [first.code,...ids,first.token,request,'controller'];
  const challenge = proof(...args);
  assert.equal(matchesProof(challenge,proof(...args)),true);
  for (const [index,value] of [[0,first.code.toLowerCase()],[1,ids[1]],[2,ids[0]],
    [3,newInvite(185001).token],[4,randomUUID()],[5,'host']]) {
    assert.equal(matchesProof(challenge,proof(...args.with(index,value))),false);
  }
  assert.throws(()=>proof(first.code.slice(1),...args.slice(1)),{code:'invalid_code'});
});

test('five progressively spaced retries exhaust only the dialer, a live connection cancels stale callbacks',async()=>{
  const steps=[],states=[];
  let time=0,dials=0;
  const dialer=reconnect({now:()=>time, schedule:(run,ms)=>{steps.push({run,ms});return steps.length;},
    cancel:()=>{},dial:async()=>{dials++;throw Error('unreachable')},change:s=>states.push(s)});
  dialer.start(false);
  for (const delay of [1000,2000,4000,8000,16000]) {
    const {run,ms}=steps.shift();
    assert.equal(ms,delay);
    time+=ms;
    assert.deepEqual(states.at(-1),{state:'retrying',attempt:dials+1,nextRetryAt:time});
    await run();
  }
  assert.equal(dials,5);
  assert.deepEqual(states.at(-1),{state:'exhausted'});
  assert.equal(steps.length,0);
  dialer.start(true);
  await Promise.resolve();
  assert.equal(dials,6);
  dialer.stop();
  await steps.shift().run();
  assert.equal(dials,6);
});

test('LAN discovery rejects public, off-link and unsafe display data',()=>{
  const interfaces=lanInterfaces('0.0.0.0',{wifi:[
    {family:'IPv4',address:'192.168.23.8',cidr:'192.168.23.8/24'},
    {family:'IPv4',address:'203.0.113.5',cidr:'203.0.113.5/24'},
    {family:'IPv4',address:'127.0.0.1',cidr:'127.0.0.1/8',internal:true},
  ]});
  assert.equal(interfaces.length,1);
  assert.ok(onLink('192.168.23.4',interfaces));
  for (const ip of ['127.0.0.1','10.1.0.1','203.0.113.8','192.168.24.4','::1']) assert.equal(onLink(ip,interfaces),false);
  assert.throws(()=>deviceInfo({id:'f'.repeat(64),name:'A\u202e.test',platform:'linux'}));
});
