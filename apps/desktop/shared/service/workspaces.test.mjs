import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {directory,directoryRetries,discover,inventoryDirectories,migrateDirectoryPins,pickedDirectory,
  restoredDirectory,sameDirectoryPath,workspacePath} from './workspaces.mjs';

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
  assert.equal(legacy.identity,JSON.stringify(['ubuntu','12','34','/home/me/project']));
  assert.equal(alias.identity,legacy.identity);
  assert.ok(sameDirectoryPath(legacy.path,alias.path,true));
  assert.equal(sameDirectoryPath(legacy.path,alias.path.replace('project','Project'),true),false);
  assert.notEqual(directory('//wsl$/Debian/home/me/project',windows).identity,legacy.identity);
  for(const input of ['C:/work','//?/C:/work','/mnt/C/work','//wsl$/Ubuntu/mnt/C/work',
    '//?/UNC/wsl.localhost/Ubuntu/mnt/C/work'])
    assert.deepEqual(directory(input,windows),{path:win('C:/work'),identity:JSON.stringify(['','12','34','56'])});
});

test('a Windows WSL project survives changing directory birth times but not a different file ID or path',async()=>{
  const path=win('//wsl.localhost/Ubuntu/home/me/Project');
  const initial=directory(path,windows);
  const afterWrite={...windows,statPath:()=>({...stamp,birthtimeNs:987654321000000000n})};
  const alias=await pickedDirectory('//?/UNC/wsl$/UBUNTU/home/me/Project',afterWrite);
  assert.equal(alias.identity,initial.identity);
  assert.ok(sameDirectoryPath(path,alias.path,true));
  assert.deepEqual(await pickedDirectory(path,afterWrite),initial);
  for(const field of ['dev','ino']){
    const changed=await pickedDirectory(path,{...windows,statPath:()=>({...stamp,[field]:87n})});
    assert.notEqual(changed.identity,initial.identity);
  }
  for(const redirected of ['//wsl$/Ubuntu/home/me/project','//wsl$/Ubuntu/home/me/Other',
    '//wsl$/Debian/home/me/Project']){
    const other=await pickedDirectory(redirected,afterWrite);
    assert.notEqual(other.identity,initial.identity);
    assert.equal(sameDirectoryPath(path,other.path,true),false);
  }
  for(const invalid of [{ino:0n},{dev:undefined},{isDirectory:()=>false}])
    await assert.rejects(pickedDirectory(path,{...windows,statPath:()=>({...stamp,...invalid})}),unavailable);
});

test('legacy WSL migration carries only the saved device and file ID into an offline binding',async()=>{
  const path=win('//?/UNC/wsl$/Ubuntu/home/me/Project');
  const old={workspace_id:'kept',path,identity:JSON.stringify(['ubuntu','12','34','56'])};
  const saved=restoredDirectory(old,true);
  const fresh=await pickedDirectory(path,{...windows,statPath:()=>({...stamp,birthtimeNs:57n})});
  assert.deepEqual(saved,{...fresh,workspace_id:'kept',offline:true});
  assert.deepEqual(restoredDirectory(saved,true),saved);
  assert.deepEqual(await inventoryDirectories([{path,count:1}],[saved],windows),[]);
  for(const tuple of [['debian','12','34','56'],['ubuntu','13','34','56'],['ubuntu','12','35','56'],
    ['ubuntu','12','34','/home/me/Other'],['ubuntu',12,34,56],['ubuntu','12','34'],['ubuntu','12','34','']]){
    const stale=restoredDirectory({...old,identity:JSON.stringify(tuple)},true);
    assert.notEqual(stale.identity,fresh.identity);
  }
  const redirected=await pickedDirectory(path,{...windows,resolvePath:()=>win('//wsl$/Ubuntu/home/me/Other')});
  assert.notEqual(saved.identity,redirected.identity);
  assert.equal(sameDirectoryPath(saved.path,redirected.path,true),false);
  assert.equal(old.identity,JSON.stringify(['ubuntu','12','34','56']));
});

test('persisting a verified WSL upgrade cannot revive removed, offline, redirected or repinned grants',()=>{
  const saved={workspace_id:'keep',path:win('//wsl$/Ubuntu/home/me/Project'),
    identity:JSON.stringify(['ubuntu','12','34','56'])};
  const verified={...directory('//wsl.localhost/UBUNTU/home/me/Project',windows),workspace_id:'keep'};
  const prefs={directories:[{...saved}],roots:['untouched'],scopes:{kilo:'all'}};
  assert.equal(migrateDirectoryPins(prefs,[{...verified,offline:true}],true),false);
  assert.equal(migrateDirectoryPins(prefs,[{...verified,workspace_id:'removed'}],true),false);
  for(const path of ['//wsl$/Ubuntu/home/me/project','//wsl$/Ubuntu/home/me/Other',
    '//wsl$/Debian/home/me/Project','//server/Ubuntu/home/me/Project'])
    assert.equal(migrateDirectoryPins(prefs,[{...verified,path:win(path)}],true),false);
  const repinned={...saved,identity:JSON.stringify(['ubuntu','12','99','56'])};
  assert.equal(migrateDirectoryPins({directories:[repinned]},[verified],true),false);
  assert.deepEqual(prefs.directories,[saved]);
  assert.equal(migrateDirectoryPins(prefs,[verified],true),true);
  assert.deepEqual(prefs,{directories:[{...saved,identity:verified.identity}],roots:['untouched'],scopes:{kilo:'all'}});
  assert.equal(migrateDirectoryPins(prefs,[verified],true),false);
});

test('local drives, ordinary SMB, WSL drive aliases and POSIX mounts retain the birth time check',async()=>{
  for(const [path,win] of [['D:/work',true],['//nas/share/project',true],
    ['//wsl.example/Ubuntu/home/me/Project',true],['//wsl$/Ubuntu/mnt/D/work',true],['/mnt/d/work',false]]){
    const options={...windows,win,...(!win&&{home:'/home/owner'})};
    const before=await pickedDirectory(path,options);
    const after=await pickedDirectory(path,{...options,statPath:()=>({...stamp,birthtimeNs:57n})});
    assert.notEqual(before.identity,after.identity,path);
    assert.equal(restoredDirectory(before,win).identity,before.identity);
    assert.equal(JSON.parse(before.identity)[3],'56');
  }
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
  await nextTurn();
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

test('POSIX picks share a deadline through stat and a late result never becomes a cached pin',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const path='/mnt/portable/project';
  const entered=Promise.withResolvers(),blocked=Promise.withResolvers();
  let calls=0;
  const options={win:false,home:'/home/owner',env:{},resolvePath:async p=>p,
    statPath:async(p,flags)=>{
      assert.equal(p,path);
      assert.deepEqual(flags,{bigint:true});
      if(++calls===1){
        entered.resolve();
        return blocked.promise;
      }
      return {...stamp,ino:91n};
    }};
  const first=assert.rejects(pickedDirectory(path,options),unavailable);
  await entered.promise;
  t.mock.timers.tick(4999);
  const second=assert.rejects(pickedDirectory(path,options),unavailable);
  t.mock.timers.tick(1);
  await Promise.all([first,second]);
  assert.deepEqual(directoryRetries([{path}]),[]);
  await assert.rejects(pickedDirectory(path,options),unavailable);
  assert.equal(calls,1);
  blocked.resolve(stamp);
  await nextTurn();
  assert.deepEqual(directoryRetries([{path}]),[{path}]);
  assert.deepEqual(await pickedDirectory(path,options),{path,identity:JSON.stringify(['','12','91','56'])});
  assert.equal(calls,2);
});

test('history readers share a global limit and discard queued work when mapped drives stall',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const blocked=Promise.withResolvers(),visited=[],resolved=[];
  const options={...windows,lstatPath:path=>{visited.push(path);return blocked.promise;},
    resolvePath:path=>{resolved.push(path);return path;}};
  const roots=['M','N','P','Q'].map(d=>({path:win(d+':/team/work'),count:1}));
  const first=inventoryDirectories(roots,[],options);
  const second=inventoryDirectories(roots.slice(2),[],options);
  assert.deepEqual(visited,[win('M:/team'),win('N:/team')]);
  assert.deepEqual(directoryRetries(roots.slice(2)),[roots[2]]);
  const local=win('C:/available');
  assert.deepEqual(await pickedDirectory(local,windows),directory(local,windows));
  t.mock.timers.tick(5000);
  assert.deepEqual(await Promise.all([first,second]),[[],[]]);
  blocked.resolve({isSymbolicLink:()=>false});
  await nextTurn();
  assert.deepEqual(visited,[win('M:/team'),win('N:/team')]);
  assert.deepEqual(resolved,[]);
});

test('saturated native lookups leave other grants eligible for a fresh recovery pass',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const blocked=Promise.withResolvers(),visited=[],stats=[];
  const paths=['M','N','P','Q'].map(d=>win(d+':/work'));
  const last={path:paths.at(-1)};
  const lookups=paths.map(path=>assert.rejects(pickedDirectory(path,{...windows,
    resolvePath:async p=>{visited.push(p);await blocked.promise;return p;},
    statPath:p=>{stats.push(p);return stamp;}}),unavailable));
  assert.deepEqual(visited,paths.slice(0,3));
  t.mock.timers.tick(5000);
  await Promise.all(lookups);
  assert.deepEqual(directoryRetries([last]),[]);
  blocked.resolve();
  await nextTurn();
  assert.deepEqual(stats,[]);
  assert.deepEqual(visited,paths.slice(0,3));
  assert.deepEqual(directoryRetries([last]),[last]);
  assert.deepEqual(await pickedDirectory(last.path,windows),directory(last.path,windows));
});

test('a stalled history link does not discard completed roots or extend the batch deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const remote=win('M:/junction/work'),local=win('D:/local'),late=win('N:/other');
  const link=Promise.withResolvers(),localStat=Promise.withResolvers(),lateStat=Promise.withResolvers();
  const started=Promise.withResolvers(),resolved=[];
  const options={...windows,
    lstatPath:async path=>{
      if(path===late){started.resolve();return lateStat.promise;}
      return {isSymbolicLink:()=>path===win('M:/junction')};
    },
    readlinkPath:()=>link.promise,resolvePath:path=>{resolved.push(path);return path;},
    statPath:()=>localStat.promise};
  const inventory=inventoryDirectories([{path:remote,count:5},{path:local,count:3},{path:late,count:7}],[],options);
  t.mock.timers.tick(4500);
  localStat.resolve(stamp);
  await started.promise;
  t.mock.timers.tick(500);
  assert.deepEqual(await inventory,[{pin:directory(local,windows),count:3}]);
  link.resolve(win('//nas/share/redirect'));
  lateStat.resolve({isSymbolicLink:()=>false});
  await nextTurn();
  assert.deepEqual(resolved,[local]);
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

test('async inventory rejects ungranted shares and local junctions to them before network I/O',async()=>{
  const share=directory('//nas/share/project',windows);
  const offline={...directory('//nas/share/away',windows),offline:true};
  const alias=win('D:/alias'),local=win('D:/local');
  const seen=[],resolved=[];
  const options={...windows,
    lstatPath:async path=>{seen.push(path);return {isSymbolicLink:()=>path===alias};},
    readlinkPath:async()=>win('//?/UNC/server/private/path'),
    resolvePath:async path=>{resolved.push(path);return path;}};
  const roots=['//?/UNC/NAS/Share/Project','//nas/share/away','//nas/share/project/child',
    '//wsl$/Ubuntu/home/me/work','//other/share/work','D:/alias/project',local]
    .map((path,i)=>({path,count:i+1}));
  assert.deepEqual(await inventoryDirectories(roots,[share,offline],options),
    [{pin:share,count:1},{pin:directory(local,windows),count:7}]);
  assert.deepEqual(seen,[alias,local]);
  assert.deepEqual(resolved,[local]);
});

test('an in-flight explicit pick cannot lend its lookup to an unchecked history alias',async()=>{
  const alias=win('Z:/alias'),blocked=Promise.withResolvers();
  const pick=pickedDirectory(alias,{...windows,resolvePath:()=>blocked.promise});
  const inventory=inventoryDirectories([{path:alias,count:2}],[],{...windows,
    lstatPath:async()=>({isSymbolicLink:()=>true}),readlinkPath:async()=>win('//nas/share/project')});
  blocked.resolve(alias);
  assert.deepEqual(await pick,directory(alias,windows));
  assert.deepEqual(await inventory,[]);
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
