import test from 'node:test';
import assert from 'node:assert/strict';
import {directory,discover,pickedDirectory,sameDirectoryPath,workspacePath} from './workspaces.mjs';

const win=path=>path.replaceAll('/','\\');
const unavailable={code:'workspace_unavailable'};
const stamp={isDirectory:()=>true,dev:12n,ino:34n,birthtimeNs:56n};
const windows={win:true,home:win('C:/Users/owner'),env:{},resolvePath:path=>path,statPath:()=>stamp};

test('explicit Windows picks normalize UNC and retain WSL and drive identities',()=>{
  const project=win('//NAS/Share/Team Folder/项目');
  const normal=directory(project,windows);
  assert.deepEqual(normal,{path:project,identity:JSON.stringify([win('//nas/share/'),'12','34','56'])});
  for(const path of ['//?/UNC/NAS/Share/Team Folder/项目','//NAS/Share/Team Folder/项目/'])
    assert.deepEqual(directory(path,windows),normal);
  assert.deepEqual(directory(project,{...windows,resolvePath:()=>win('//?/unc/NAS/Share/Team Folder/项目')}),normal);
  for(const path of ['//nas/other/Team','//backup/share/Team'])
    assert.notEqual(directory(path,windows).identity,normal.identity);
  for(const field of ['dev','ino','birthtimeNs'])
    assert.notEqual(directory(project,{...windows,statPath:()=>({...stamp,[field]:98n})}).identity,normal.identity);
  assert.throws(()=>directory(project,{...windows,statPath:()=>({...stamp,ino:0n})}),unavailable);

  const legacy=directory('//wsl.localhost/Ubuntu/home/me/project',windows);
  const alias=directory('//?/UNC/wsl$/UBUNTU/home/me/project',windows);
  assert.equal(legacy.identity,JSON.stringify(['ubuntu','12','34','56']));
  assert.equal(alias.identity,legacy.identity);
  assert.ok(sameDirectoryPath(legacy.path,alias.path,true));
  assert.equal(sameDirectoryPath(legacy.path,alias.path.replace('project','Project'),true),false);
  assert.notEqual(directory('//wsl$/Debian/home/me/project',windows).identity,legacy.identity);
  for(const input of ['C:/work','//?/C:/work','/mnt/C/work','//wsl$/Ubuntu/mnt/C/work',
    '//?/UNC/wsl.localhost/Ubuntu/mnt/C/work'])
    assert.deepEqual(directory(input,windows),{path:win('C:/work'),identity:JSON.stringify(['','12','34','56'])});
});

test('overlapping Windows lookups share a deadline and leave other grants usable',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const blocked=Promise.withResolvers();
  const remote=win('//nas/blocked/work'),local=win('D:/local');
  let lookups=0;
  const options={...windows,resolvePath:async path=>{
    if(path===local)return path;
    lookups++;
    return blocked.promise;
  }};
  const first=assert.rejects(pickedDirectory(remote,options),unavailable);
  const second=assert.rejects(pickedDirectory('//?/UNC/nas/blocked/work',options),unavailable);
  assert.deepEqual(await pickedDirectory(local,options),directory(local,windows));
  t.mock.timers.tick(5000);
  await Promise.all([first,second]);
  await assert.rejects(pickedDirectory(remote,options),unavailable);
  assert.equal(lookups,1);
  blocked.resolve(remote);
});

test('a failed Windows lookup is retried once the share becomes reachable',async()=>{
  const path=win('//nas/retry/work');
  let attempts=0;
  const options={...windows,resolvePath:async()=>{
    if(++attempts===1)throw Object.assign(Error(),{code:'ENOENT'});
    return win('//?/UNC/nas/retry/work');
  }};
  await assert.rejects(pickedDirectory(path,options),unavailable);
  assert.deepEqual(await pickedDirectory(path,options),directory(path,windows));
  assert.equal(attempts,2);
});

test('malformed, root, device and invalid component names fail before lookup',()=>{
  let reads=0;
  const options={...windows,resolvePath:path=>{reads++;return path;}};
  for(const path of [null,'','relative','C:work','C:/','//?/C:/','/mnt/c/','//wsl$/Ubuntu/mnt/c/',
    '//nas','//nas/share','//nas/share/','//?/UNC/nas/share/','//wsl.localhost/Ubuntu/',
    '///nas/share/dir','//nas//dir','//nas/share//dir','//nas/share/dir//','//nas host/share/dir',
    '//nas@SSL/share/dir','//./pipe/name','//?/GLOBALROOT/Device/HarddiskVolume1/private',
    '//?/Volume{00000000-0000-0000-0000-000000000000}/private','//nas/PiPe/name','//nas/ipc$/file',
    '//?/UNC/nas/IPC$/file','//wsl$/../mnt/c/work','//nas/../file','//nas/share/./work',
    'C:/a/../b','//nas/share/../file','//nas/share/file:stream','//nas/share/dir /child',
    '//nas/share/bad.','//nas/share/con.txt','//nas/share/LPT4','//nas/share/COM¹.txt',
    '//nas/share/a*','//nas/share/a?','//nas/share/ab|cd','//nas/share/<dir>','//nas/share/"name"',
    '//nas/share/\0bad','//nas/share/bad\x7f','C:/NUL.txt','C:/bad:stream','//nas/share/'+'x'.repeat(4096)])
    assert.throws(()=>directory(path,options),unavailable,String(path));
  assert.equal(reads,0);
  for(const path of ['//nas/share/dir',win('//nas/share/dir')])
    assert.throws(()=>workspacePath(path,false),unavailable);
  assert.equal(workspacePath('/mnt/c/local',false),'/mnt/c/local');
});

test('inventory never probes UNC paths and only reuses the exact active grant',()=>{
  let reads=0;
  const grant=directory('//nas/Share/Work',windows);
  const options={...windows,inventory:[grant],resolvePath:path=>{reads++;return path;},statPath:()=>{reads++;return stamp;}};
  assert.deepEqual(directory('//?/UNC/NAS/share/work',options),grant);
  for(const input of ['//other/share/work','//nas/other/work','//nas/share/work/child',
    '//nas/share/work2','//wsl$/Ubuntu/home/me/work','//?/UNC/other/share/work'])
    assert.throws(()=>directory(input,options),unavailable);
  assert.throws(()=>directory(grant.path,{...options,inventory:[]}),unavailable);
  assert.throws(()=>directory(grant.path,{...options,inventory:[{...grant,offline:true}]}),unavailable);
  assert.equal(reads,0);
});

test('system folders and native profiles remain private across aliases and resolved targets',()=>{
  for(const name of ['codex','claude','dsh','pi','gemini','antigravity','zcode','kimi-code','kimi',
    'opencode','copilot','hermes','minimax','minimax-team_2','cline','kilo','qoder','qodercn','qoder-cn','cursor']){
    assert.throws(()=>directory('//server/share/.'+name+'/project',windows),unavailable);
    assert.throws(()=>directory('C:/work',{...windows,resolvePath:()=>win('C:/data/.'+name)}),unavailable);
  }
  for(const path of ['//wsl$/Ubuntu/etc/private','//wsl.localhost/Ubuntu/home/me',
    '//?/UNC/wsl$/Ubuntu/root/project','C:/Users/owner','C:/Users/owner/.local/share/kilo/data',
    'C:/Users/owner/.config/opencode','C:/Vault','C:/Vault/hidden/data','//nas/share/secrets/child'])
    assert.throws(()=>directory(path,{...windows,env:{
      CURSOR_CONFIG_DIR:win('C:/Vault/hidden'),QODERCN_CONFIG_DIR:win('//nas/share/secrets'),
    }}),unavailable,path);
  assert.equal(directory('//nas/share/.cursor-project',windows).path,win('//nas/share/.cursor-project'));
  assert.equal(directory('C:/Users/owner/project',windows).path,win('C:/Users/owner/project'));
});

test('agents without a discovery provider do not fall back to Pi',async()=>{
  assert.deepEqual(await discover('kilo',{}),[]);
  assert.deepEqual(await discover('dsh',{}),[]);
});

test('a picker result cannot redirect to a different share', async()=>{
  for(const input of ['D:/project','//nas/work/project','//wsl$/Ubuntu/home/me/project']){
    const options={...windows,resolvePath:()=>win('//other/work/project')};
    assert.throws(()=>directory(input,options),unavailable);
    await assert.rejects(pickedDirectory(input,options),unavailable);
  }
});
