// Loaded only in this profile. Keep the actual credential out of inherited
// environments. Record only the model field of the provider's SSE response.
import { readFileSync, appendFileSync } from 'node:fs';
import { root, packages, model, baseURL, credential } from './paths.mjs';

const host = process.env.RW_HOST;
const placeholder = process.env.RW_LOCAL_AUTH;
// Pi preserves an explicit fetch implementation installed after dispatcher import.
if (process.env.RW_PI_DISPATCHER === '1') await import(packages + '/pi/node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js');
const send = globalThis.fetch;
const record = fields => appendFileSync(root + '/' + host + '.events',
  JSON.stringify({ at: Date.now(), ...fields }) + '\n');

async function observe(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        let chunk;
        try { chunk = JSON.parse(line.slice(5)); } catch { continue; }
        if (typeof chunk.model === 'string') {
          record({ returned: /^[\w./:-]{1,96}$/.test(chunk.model) ? chunk.model : 'invalid' });
          return;
        }
      }
    }
  } finally { void reader.cancel(); }
}

globalThis.fetch = async (input, init) => {
  const url = String(input.url ?? input);
  const headers = new Headers(init?.headers ?? input.headers);
  if (!placeholder || headers.get('authorization') !== 'Bearer ' + placeholder) return send(input, init);
  if (url !== baseURL + '/chat/completions') throw Error('Unexpected local provider route');
  const body = JSON.parse(init?.body ?? await input.clone().text());
  if (body.model !== model) throw Error('Unexpected local model');
  const key = readFileSync(credential(host), 'utf8').trim();
  headers.set('authorization', 'Bearer ' + key);
  record({ requested: body.model, stream: body.stream });
  const response = await send(input, { ...init, headers, redirect: 'error' });
  const denied = response.status === 403 &&
    (await response.clone().text()).includes('no access to model ' + model);
  record({ http: response.status, denied });
  if (response.ok && response.body) void observe(response.clone()).catch(() => record({ observation: 'failed' }));
  return response;
};
