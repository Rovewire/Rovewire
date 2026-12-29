// Real Chromium renderer in an isolated profile. Never connect to a user's CDP session.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const [edge,url,output] = process.argv.slice(2);
assert.match(url,/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/);
const origin = new URL(url).origin;
const profile = mkdtempSync(join(tmpdir(),'rw-web-'));
const errors = [], requested = new Set();
let connected = false;
const browser = spawn(edge,['--headless=new','--no-first-run','--disable-background-networking',
  '--disable-extensions','--remote-debugging-port=0','--window-size=1360,900',
  '--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:['ignore','ignore','pipe']});
const end = once(browser,'exit');
const deadline = setTimeout(()=>browser.kill(),30000);
const pending = new Map();
let seq = 0, socket;
function call(method,params={},sessionId) {
  return new Promise((resolve,reject)=>{
    pending.set(++seq,{resolve,reject});
    socket.send(JSON.stringify({id:seq,method,params,sessionId}));
  });
}
try {
  for await (const line of createInterface({input:browser.stderr})) {
    const match = line.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/);
    if (match) { socket = new WebSocket(match[1]); break; }
  }
  assert(socket,'Edge debugging endpoint unavailable');
  await once(socket,'open');
  socket.onclose = () => {
    for (const {reject} of pending.values()) reject(Error('Browser closed'));
  };
  socket.onmessage = ({data})=>{
    const {id,result,error,method,params} = JSON.parse(data);
    if (method === 'Network.requestWillBeSent') {
      const u = new URL(params.request.url);
      if (/^https?:$/.test(u.protocol) && u.origin !== origin) errors.push('external resource');
    }
    if (method === 'Network.responseReceived') {
      const u = new URL(params.response.url);
      if (u.origin === origin) {
        if (params.response.status >= 400) errors.push(u.pathname+' '+params.response.status);
        else requested.add(u.pathname);
      }
    }
    if (method === 'Network.eventSourceMessageReceived' && params.eventName === 'hello') connected = true;
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.text);
    if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.push(params.entry.text.slice(0,180));
    if (!pending.has(id)) return;
    if (error) pending.get(id).reject(Error(error.message));
    else pending.get(id).resolve(result);
    pending.delete(id);
  };
  const {targetId} = await call('Target.createTarget',{url:'about:blank'});
  const {sessionId} = await call('Target.attachToTarget',{targetId,flatten:true});
  const page = (method,params) => call(method,params,sessionId);
  await page('Page.enable');
  for (const tool of ['Network','Runtime','Log']) await page(tool+'.enable');
  await page('Page.addScriptToEvaluateOnNewDocument',{
    source:"addEventListener('flutter-first-frame',()=>window.rendered=true,{once:true})",
  });
  await page('Page.navigate',{url});
  async function evaluate(expression) {
    const {result,exceptionDetails} = await page('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    assert(!exceptionDetails,JSON.stringify(exceptionDetails));
    return result.value;
  }
  async function visible(expression) {
    await evaluate('new Promise((ok,fail)=>{const check=()=>{if('+expression+') ok(true);'+
      'else if(performance.now()>15000) fail("Frame not rendered"); else requestAnimationFrame(check)};check()})');
  }
  await visible("window.rendered && document.querySelector('flutter-view')");
  const essential = ['/flutter_bootstrap.js','/main.dart.js','/status','/api/catalog'];
  const ready = () => connected && essential.every(path=>requested.has(path));
  while (!ready() && !errors.length && await evaluate('performance.now()<20000')) {
    await evaluate('new Promise(ok=>requestAnimationFrame(()=>ok(true)))');
  }
  assert.equal(await evaluate('document.title'),'Rovewire');
  if (output) {
    const {data} = await page('Page.captureScreenshot',{format:'png'});
    writeFileSync(output,Buffer.from(data,'base64'),{flag:'wx'});
  }
  const paths = [...requested].sort();
  console.log(JSON.stringify({connected,paths,errors}));
  assert.deepEqual(errors,[]);
  assert.ok(ready());
  assert.ok(paths.some(p=>p.endsWith('/canvaskit.wasm')));
  await call('Browser.close');
  await end;
} finally {
  clearTimeout(deadline);
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) browser.kill();
  await end;
  rmSync(profile,{recursive:true,force:true,maxRetries:3});
}
