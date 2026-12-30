import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { flutterSite, webFiles } from './flutter-site.mjs';
import { siteFixture } from './fixtures/site.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'rw-site-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return siteFixture(dir);
}

async function server(t,root) {
  const send = flutterSite(root);
  const site = createServer(async (req,res) => {
    if (!await send(req.url,res)) res.writeHead(404).end();
  });
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  t.after(() => new Promise(resolve => site.close(resolve)));
  return path => fetch('http://127.0.0.1:'+site.address().port+path);
}

test('offline entry, renderer and fonts are served with correct types and no checkout access',async t => {
  const root = fixture(t);
  writeFileSync(join(root,'debug.map'),'private');
  const get = await server(t,root);
  const index = await get('/');
  assert.equal(await index.text(),'index.html');
  const policy = index.headers.get('content-security-policy');
  assert.match(policy,/script-src 'self' 'wasm-unsafe-eval'/);
  assert.doesNotMatch(policy,/'unsafe-eval'|https?:/);
  for (const name of webFiles) {
    const res = await get('/'+name);
    assert.equal(res.status,200,name);
    assert.equal(await res.text(),name);
    if (name.endsWith('.wasm')) assert.equal(res.headers.get('content-type'),'application/wasm');
    if (name.endsWith('.ttf')) assert.equal(res.headers.get('content-type'),'font/ttf');
  }
  for (const name of ['debug.map','main.dart.js.map','pubspec.yaml','lib/main.dart',
    'flutter_service_worker.js','api/events','status','%2findex.html','.last_build_id']) {
    assert.equal((await get('/'+name)).status,404,name);
  }
});

test('incomplete builds and links outside the release fail closed',async t => {
  const root = fixture(t);
  const file = join(root,'main.dart.js');
  const get = await server(t,root);
  rmSync(file);
  assert.throws(() => flutterSite(root),/Incomplete Flutter/);
  assert.equal((await get('/main.dart.js')).status,503);
  if (process.platform !== 'win32') {
    symlinkSync(import.meta.filename,file);
    assert.throws(() => flutterSite(root),/Incomplete Flutter/);
    assert.equal((await get('/main.dart.js')).status,503);
  }
});

test('a built release includes the self-hosted renderer and local fonts',
  {skip:!process.env.ROVEWIRE_TEST_WEB_ROOT},async t => {
    const get = await server(t,process.env.ROVEWIRE_TEST_WEB_ROOT);
    assert.match(await (await get('/')).text(),/src="flutter_bootstrap.js"/);
    assert.match(await (await get('/flutter_bootstrap.js')).text(),/canvasKitBaseUrl:\s*["']canvaskit\//);
    const manifest = await (await get('/assets/FontManifest.json')).json();
    const emoji = manifest.find(font => font.family === 'Noto Color Emoji');
    assert.ok(emoji?.fonts.some(font => font.asset === 'fonts/Noto-COLRv1.ttf'));
    for (const font of manifest.flatMap(entry => entry.fonts)) {
      assert.ok(webFiles.includes('assets/'+font.asset),font.asset);
    }
    assert.match(await (await get('/assets/fonts/NotoEmoji_LICENSE.txt')).text(),/SIL Open Font License/);
    for (const name of webFiles) {
      const res = await get('/'+name);
      assert.equal(res.status,200,name);
      assert.ok((await res.arrayBuffer()).byteLength>0,name);
    }
  });

test('the controller build retains pairing and sessions but omits local Agent management',
  {skip:!process.env.ROVEWIRE_TEST_CONTROLLER_ROOT},async t => {
    for (const [root, local] of [
      [process.env.ROVEWIRE_TEST_WEB_ROOT, true],
      [process.env.ROVEWIRE_TEST_CONTROLLER_ROOT, false],
    ]) {
      assert.ok(root,'Provide both Web builds with --source-maps');
      const get = await server(t,root);
      assert.equal((await get('/main.dart.js.map')).status,404);
      const map = JSON.parse(readFileSync(join(root,'main.dart.js.map'),'utf8'));
      const modules = new Set(map.sources.map(path => path.split('/lib/src/').at(-1)));
      for (const file of ['settings/pairing.dart','core/session.dart']) {
        assert.ok(modules.has(file),file);
      }
      for (const file of ['settings/connections.dart','settings/connections_data.dart']) {
        assert.equal(modules.has(file),local,file);
      }
    }
  });
