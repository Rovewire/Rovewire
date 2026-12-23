// Real Chromium renderer in an isolated profile. Never connect to a user's CDP session.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const [edge,url,mode,output] = process.argv.slice(2);
const browser = spawn(edge,['--headless=new','--no-first-run','--disable-background-networking',
  '--disable-extensions','--remote-debugging-port=0','--window-size=1360,900',
  '--user-data-dir='+output+'-'+randomUUID(),'about:blank'],{windowsHide:true,stdio:['ignore','ignore','pipe']});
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
    const {id,result,error} = JSON.parse(data);
    if (!pending.has(id)) return;
    if (error) pending.get(id).reject(Error(error.message));
    else pending.get(id).resolve(result);
    pending.delete(id);
  };
  const {targetId} = await call('Target.createTarget',{url:'about:blank'});
  const {sessionId} = await call('Target.attachToTarget',{targetId,flatten:true});
  const page = (method,params) => call(method,params,sessionId);
  await page('Page.enable');
  await page('Page.navigate',{url});
  async function evaluate(expression) {
    const {result,exceptionDetails} = await page('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    assert(!exceptionDetails,JSON.stringify(exceptionDetails));
    return result.value;
  }
  async function visible(expression) {
    await evaluate('new Promise((ok,fail)=>{const check=()=>{if('+expression+') ok(true);'+
      'else if(performance.now()>15000) fail(document.body?.innerText); else requestAnimationFrame(check)};check()})');
  }
  await visible("document.querySelector('#settings-btn') && !document.querySelector('#settings-btn [title=正在重连]')");
  await evaluate("document.querySelector('#settings-btn').click()");
  const expected = mode === 'error' ? '网关不可用' : '暂无 Agent';
  await visible("document.querySelector('#sidebar-diag-btn')?.innerText.includes('"+expected+"')");
  await evaluate("document.querySelector('#sidebar-diag-btn').click()");
  const diagnostic = mode === 'error' ? 'gateway_missing' : 'Gateway 已连接';
  await visible("document.querySelector('#diagnostics-root')?.innerText.includes('"+diagnostic+"')");
  const {data} = await page('Page.captureScreenshot',{format:'png'});
  writeFileSync(output+'.png',Buffer.from(data,'base64'),{flag:'wx'});
  console.log(JSON.stringify({url,expected,diagnostic,title:await evaluate('document.title')}));
  await call('Browser.close');
  await end;
} finally {
  clearTimeout(deadline);
  socket?.close();
  if (browser.exitCode === null) browser.kill();
}
