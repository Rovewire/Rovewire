import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { model, root, packages, credential } from './paths.mjs';

export async function verify(host, target, call, log) {
  if (!existsSync(credential(host))) return { error: 'no_credentials' };
  const {binding} = await call('session.create',target,{profile:{}});
  const {session_id,binding_id} = binding;
  const bound = {session_id,binding_id};
  const id = randomUUID();
  const marker = 'RW-' + host.toUpperCase() + '-' + id.slice(0,8);
  const events = root + '/' + host + '.events';
  const at = Date.now();
  const result = { at, marker, verified:false };
  const persist = () => writeFileSync(root + '/' + host + '.proof',JSON.stringify(result));
  persist();
  log(host,'created',session_id,id,marker);
  const receipt = await call('message.submit',bound,{
    client_message_id: id, mode: host !== 'dsh' ? 'start' : 'queue',
    content:[{ id:'p',type:'text',text:'Do not use tools. Reply with exactly this text and nothing else: ' + marker }]
  },id);
  log(host,'receipt',receipt.state,receipt.attempt_id);
  let interval = 100;
  while (Date.now() - at < 90000) {
    const {records} = await call('history.page',bound,{limit:50}).catch(error=>{
      if (error.code === 'execution_failed') return {records:[]};
      throw error;
    });
    const messages = records.filter(r=>r.kind==='message.committed').map(r=>r.payload);
    const response = messages.find(m=>m.role==='assistant');
    const trace = existsSync(events) ? readFileSync(events,'utf8').trim().split('\n').map(s=>JSON.parse(s)).filter(e=>e.at>=at) : [];
    result.http = trace.findLast(e=>e.http)?.http;
    result.providerModel = trace.findLast(e=>e.returned)?.returned;
    if (host !== 'dsh' && response && !existsSync(root + '/' + host + '.probe-session')) {
      writeFileSync(root + '/' + host + '.probe-session',JSON.stringify(bound),{flag:'wx'});
    }
    if (result.http >= 400) { result.error = trace.some(e=>e.denied) ? 'model_denied' : 'provider_rejected'; break; }
    if (response) {
      result.nativeModel = response.model?.model_id;
      const reply = response.content.filter(c=>c.type==='text').map(c=>c.text).join('').trim();
      result.reply = reply === marker ? reply : undefined;
      result.verified = Boolean(result.reply && result.nativeModel===model && result.providerModel===model &&
        result.http===200 && trace.some(e=>e.requested===model && e.stream));
      if (!result.verified) result.error = 'receipt_mismatch';
      break;
    }
    await delay(interval);
    interval = Math.min(1500,interval * 2);
  }
  if (!result.verified && !result.error) result.error = 'no_reply';
  log(host,'result',JSON.stringify(result));
  persist();
  return result;
}
