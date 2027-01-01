import { windowsTarget } from './windows-target.mjs';
import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { unpack } from '../local-agents/integration.mjs';
import { modeSchema } from '../../apps/desktop/shared/service/request-validation.mjs';
import { packagedAdapters } from './packaged-adapters.mjs';
import { SESSION_HOST_IDS } from './adapter-catalog.mjs';
import { checkCommonRuntime } from './adapter-archive.mjs';
const target = windowsTarget();
const node = JSON.parse(readFileSync(join(import.meta.dirname, 'node-windows-' + target.arch + '.json')));
import { runtimeForDsh } from './dsh-runtime.mjs';
import { checkFlutterRuntime, verifyDesktopVersions } from './desktop-version.mjs';

const root = resolve(import.meta.dirname,'../..');
const adapter = JSON.parse(readFileSync(join(root, 'apps/desktop/shared', target.lock)));
const version = adapter.tag.slice(1);
const manifest = 'resources/build.json';
const launcher = 'Rovewire.exe', gateway = 'runtime/rovewire-gateway.exe', nodeExe = 'runtime/node.exe';
const windowExe = 'app/RovewireWindow.exe';
const engine = 'app/flutter_windows.dll';

// The SDK output is a separate input to both assembly and verification.
// Do not include stale plugins, debugging symbols or an old asset directory.
function windowFiles(bundle) {
  const assets = [
    'AssetManifest.bin','FontManifest.json','NativeAssetsManifest.json','NOTICES.Z',
    'fonts/MaterialIcons-Regular.otf','shaders/ink_sparkle.frag','shaders/stretch_effect.frag',
    'packages/rovewire_ui/fonts/NotoSansSC.ttf','packages/rovewire_ui/fonts/OFL.txt',
    'packages/rovewire_ui/licenses/lobe-icons.txt','packages/lucide_icons_flutter/assets/lucide.ttf',
    ...[100,200,300,400,500,600].map(w =>
      'packages/lucide_icons_flutter/assets/build_font/LucideVariable-w'+w+'.ttf'),
  ];
  const required = ['RovewireWindow.exe','flutter_windows.dll','data/app.so','data/icudtl.dat',
    ...assets.map(file=>'data/flutter_assets/'+file)];
  assert.deepEqual(inventory(bundle).filter(name=>!name.endsWith('/')).sort(), required.sort(),
    'Unexpected Windows release contents. Rebuild in a clean directory and review SDK changes.');
  return new Map(required.map(name=>['app/'+name, readFileSync(join(bundle,name))]));
}
const MiB = 1024 * 1024;
const digest = data => ({bytes:data.length, sha256:createHash('sha256').update(data).digest('hex')});
const json = value => Buffer.from(JSON.stringify(value,null,2) + '\n');

// Only ship runtime code. Recreate the reference from trusted inputs on verification,
// so editing both a payload file and its manifest cannot add a file to the ZIP.
async function reference(dir, integration, bundle) {
  mkdirSync(dir);
  const snapshot = join(dir,'downloads');
  const keyFiles = JSON.parse(process.env.ROVEWIRE_UPDATE_PUBLIC_KEYS || '[]');
  const keys = keyFiles.map(file => {
    const pem = readFileSync(file,'utf8');
    assert.ok(pem.trimStart().startsWith('-----BEGIN PUBLIC KEY-----'));
    const key = createPublicKey(pem);
    assert.equal(key.asymmetricKeyType,'ed25519');
    return key.export({format:'pem',type:'spki'});
  });
  // Rebuild the same reference for --zip. Neither the ZIP's index nor its
  // build manifest can select an adapter, a version or a signing key.
  const shared = join(root,'apps/desktop/shared');
  const publicKey = readFileSync(join(shared,'update-public-keys/adapter-index-public.pem'));
  const catalog = readFileSync(join(shared,target.rules,'catalog.json'),'utf8').replaceAll('\r\n','\n');
  const {ids, files:adapters} = packagedAdapters({integration, lock:adapter, catalog, publicKey, keys, snapshot, arch:target.arch});
  await unpack(join(snapshot,adapter.asset),join(dir,'service'), adapter);
  const files = windowFiles(bundle);
  const add = (name, source = name) => files.set(name, readFileSync(join(dir,source)));
  for (const name of ['adapter-updates','cli-hosts','desktop-ipc','files','gateway-scheduler','history-window','hosts','layout','main',
    'lan-channel','lan-desktop','lan-discovery','lan-history','lan-host','lan-index','lan-networks',
    'lan-pairing','lan-summary','lan-trust','lan-wire',
    'paths','request-validation','service','session-activity','session-api','session-hub','stream-state',
    'token-usage','transfer-policy','turn-completion','wait-for','window-data','workspace-access','workspace-files','workspaces']) {
    const file = 'service/'+name+'.mjs';
    files.set(file,readFileSync(join(shared,file)));
  }
  // An otherwise valid package can still fail at startup if the service
  // imports a local module missing from the distribution allowlist.
  for (const [file, data] of files) {
    if (!file.startsWith('service/') || !file.endsWith('.mjs')) continue;
    for (const [, name] of data.toString().matchAll(/(?:from\s*|import\s*\(?\s*)['"]\.\/([\w-]+\.mjs)['"]/g)) {
      assert.ok(files.has('service/' + name), file + ' requires ' + name);
    }
  }
  files.set('service/mode-requests.json',json(modeSchema()));
  const module='service/adapter-updates.mjs';
  const code=files.get(module).toString();
  assert.ok(code.includes('const trusted = [];'));
  files.set(module,Buffer.from(code.replace('const trusted = [];','const trusted = '+JSON.stringify(keys)+';')));
  add('service/integration.json');
  add('service/common/package.json');
  for (const name of readdirSync(join(dir,'service/common/dist')).sort()) {
    if (name.endsWith('.js')) add('service/common/dist/'+name);
  }
  add('licenses/Common-Apache-2.0.txt','service/licenses/Apache-2.0.txt');
  files.set('licenses/Rovewire-Apache-2.0.txt',readFileSync(join(root,'LICENSES/Apache-2.0.txt')));
  files.set('licenses/qrcodegen-MIT.txt',readFileSync(join(root,'LICENSES/qrcodegen-MIT.txt')));
  if (ids.some(id => SESSION_HOST_IDS.includes(id))) checkCommonRuntime(files, 'service/common');
  const discovery = readdirSync(join(dir, 'service/discovery')).sort();
  assert.deepEqual(discovery, ids.map(id => id + '.json').sort(), 'Discovery files must match the catalog');
  for (const id of ['catalog', ...ids]) {
    const name = (id==='catalog' ? '' : 'discovery/') + id + '.json';
    const source = readFileSync(join(dir,'service',name));
    const rule = id === 'catalog' ? catalog :
      readFileSync(join(shared,target.rules,id+'.json'),'utf8').replaceAll('\r\n','\n');
    assert.equal(source.toString(),rule,'Frozen rule mismatch: '+id);
    if (id === 'dsh') assert.deepEqual(node, runtimeForDsh(JSON.parse(rule),target.arch), 'Unpaired DSH runtime');
    files.set('resources/'+name,source);
  }
  for (const [name, bytes] of adapters) files.set(name, bytes);
  return files;
}

function imports(file, data, dumpbin, name) {
  const pe = data.readUInt32LE(0x3c);
  assert.equal(data.readUInt32LE(pe),0x4550);
  assert.equal(data.readUInt16LE(pe+4),target.machine,'Unexpected PE machine for '+name);
  const output = execFileSync(dumpbin,['/nologo','/dependents',file],{encoding:'utf8'});
  const names = [...new Set(output.split(/\r?\n/).map(line=>line.trim().toLowerCase()).filter(line=>/^[\w.-]+\.dll$/.test(line)))];
  assert(names.length && !/UPX[0-9]/i.test(output),'Invalid import table or packed executable');
  const system = new Set(('advapi32 bcrypt bcryptprimitives cfgmgr32 combase comctl32 comdlg32 crypt32 cryptbase '+
    'dbghelp dnsapi dwmapi dxgi imm32 opengl32 uiautomationcore oleacc gdi32 iphlpapi kernel32 kernelbase msvcrt ncrypt netapi32 normaliz ntdll '+
    'ole32 oleaut32 powrprof propsys psapi rpcrt4 secur32 shell32 shlwapi synchronization '+
    'ucrtbase user32 userenv version winhttp winmm wintrust ws2_32 wtsapi32').split(' '));
  for (const dll of names) {
    assert((name === windowExe && dll === 'flutter_windows.dll') || system.has(dll.slice(0,-4)) || /^api-ms-win-(core|crt|security)-[\w-]+\.dll$/.test(dll),
      'Unexpected import in '+file+': '+dll);
  }
  return names;
}

function extract(zip, dest) {
  // ZipFile checks destination containment. Reject duplicates, ADS and NTFS aliases
  // before extraction and cap expansion even when the package manifest lies.
  // Hash the same open archive that is inspected and extracted.
  // Keep the build's PowerShell 7 module path when checking the archive.
  const result = execFileSync('pwsh.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',String.raw`
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.IO.Compression,System.IO.Compression.FileSystem
    $stream=[IO.File]::OpenRead($env:CHECK_ZIP)
    try {
      $length=$stream.Length
      $digest=(Get-FileHash -InputStream $stream -Algorithm SHA256).Hash.ToLowerInvariant()
      $stream.Position=0
      $z=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Read)
      $seen=@{}
      $bytes=0L
      foreach($entry in $z.Entries) {
        $name=$entry.FullName
        $bytes+=$entry.Length
        if ($name -notmatch '^[\w.-]+(/[\w.-]+)*/?$' -or $name -match '\.(/|$)' -or
            $seen.ContainsKey($name) -or $bytes -gt 512MB) { throw "Unsafe ZIP entry $name" }
        $seen[$name]=$true
      }
      [IO.Compression.ZipFileExtensions]::ExtractToDirectory($z,$env:CHECK_DIR)
      @{bytes=$length;sha256=$digest} | ConvertTo-Json -Compress
    } finally {
      if ($z) { $z.Dispose() }
      $stream.Dispose()
    }
  `], {encoding:'utf8',windowsHide:true,env:{...process.env,CHECK_ZIP:zip,CHECK_DIR:dest}});
  return JSON.parse(result);
}

function inventory(dir, prefix='') {
  const paths = [];
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) paths.push(path+'/',...inventory(join(dir,entry.name),path+'/'));
    else {
      assert(entry.isFile(),path);
      paths.push(path);
    }
  }
  return paths;
}

const str = {type:'string'};
const {values:args} = parseArgs({options:{
  assemble:str,app:str,zip:str,bin:str,license:str,git:str,integration:str,dumpbin:str,development:{type:'boolean'},
}});
assert(Boolean(args.assemble) !== Boolean(args.zip),'Specify --assemble or --zip');
assert.match(args.git,/^[a-f0-9]{40}$/);
assert.equal(process.versions.node,node.version);
const scratch = mkdtempSync(join(dirname(resolve(args.zip || args.assemble)),'.verify-'));
try {
  const bundle = args.app ?? join(root,'apps/desktop/build/windows',target.arch,'runner/Release');
  const files = await reference(join(scratch,'reference'),args.integration,bundle);
  const program = args.assemble || join(scratch,'unpacked');
  const build = {version,git_sha:args.git,adapter_sha:adapter.commit,adapter_sha256:adapter.sha256,
    r3_contract_sha256:adapter.r3_contract_sha256,node_version:node.version,
    development_override:!!args.development,files:{}};
  let zip;
  if (args.zip) {
    zip = extract(resolve(args.zip),program);
    const actual = JSON.parse(readFileSync(join(program,manifest)));
    assert.equal(actual.development_override,build.development_override,'Development/release mode mismatch');
    assert.equal(actual.version,version,'Unexpected desktop manifest version');
  }
  verifyDesktopVersions(version,
    args.zip ? join(program,launcher) : join(args.bin,launcher),
    args.zip ? join(program,windowExe) : join(bundle,'RovewireWindow.exe'));
  if (!args.zip) mkdirSync(program);
  const dlls = {};
  for (const [name,source] of [[launcher,launcher],[gateway,'rovewire-gateway.exe'],
    [nodeExe,process.execPath],['licenses/Node.txt',args.license]]) {
    const file = args.zip ? join(program,name) : name.endsWith('.exe') && name !== nodeExe ? join(args.bin,source) : source;
    const data = readFileSync(file);
    if (name === nodeExe) assert.deepEqual(digest(data),{bytes:node.bytes,sha256:node.sha256});
    if (name === 'licenses/Node.txt') assert.deepEqual(digest(data),{bytes:node.license_bytes,sha256:node.license_sha256});
    files.set(name,data);
  }
  for (const [name,data] of files) build.files[name] = digest(data);
  checkFlutterRuntime(build.files, target.arch);
  files.set(manifest,json(build));
  const paths = new Set();
  const sizes = {};
  for (const [name,data] of files) {
    const file = join(program,name);
    paths.add(name);
    for (let path=name;path.includes('/');) {
      path = path.slice(0,path.lastIndexOf('/'));
      paths.add(path+'/');
    }
    const group = name.endsWith('.exe') ? name : name.split('/')[0];
    sizes[group] = (sizes[group] ?? 0) + data.length;
    if (args.zip) {
      assert.ok(readFileSync(file).equals(data),'Package file differs from reference: '+name);
      if (name.endsWith('.exe') || name === engine) dlls[name] = imports(file,data,args.dumpbin,name);
    }
    else {
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,data,{flag:'wx'});
    }
  }
  assert.deepEqual(inventory(program).sort(),[...paths].sort(),'Unexpected or missing paths');
  if (args.zip) {
    const unpacked = Object.values(sizes).reduce((a,b)=>a+b,0);
    console.log(JSON.stringify({zip,unpacked,sizes,dlls,files:files.size,git:args.git,development:!!args.development},null,2));
    assert(zip.bytes <= 90*MiB && unpacked <= 220*MiB,'Over budget. Review runtime size and Rust release optimization.');
  }
} finally { rmSync(scratch,{recursive:true,force:true}); }
