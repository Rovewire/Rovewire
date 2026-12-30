import net from 'node:net';
import {timingSafeEqual} from 'node:crypto';

export const dataLanes = 6;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const privateOrigin = new URL('http://workbench.invalid/');

export function windowBinding(result, instance) {
  if (typeof instance !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(instance) ||
      result?.instance !== instance || result.revision !== 3 ||
      !hex(result.endpoint) || !hex(result.ticket) || result.endpoint === result.ticket)
    throw Error('Invalid window binding');
  return {endpoint:result.endpoint, ticket:result.ticket};
}

// Windows owns the local-only pipes and checks the connecting process ID.
// Node is always the connecting side. It must authenticate the renderer
// before giving the HTTP parser any bytes, even on a reconnection.
export function attachWindow(server, binding, connect = path => net.connect(path)) {
  const proof = Buffer.from(binding.ticket, 'ascii');
  const sockets = new Set();
  const ready = new WeakMap();
  const retries = new Set();
  let closed = false;

  function lane(index, delay = 0) {
    if (closed) return;
    if (delay) {
      const retry = setTimeout(() => {
        retries.delete(retry);
        open(index, delay);
      }, delay);
      retries.add(retry);
    } else open(index, 0);
  }

  function open(index, delay) {
    if (closed) return;
    const path = '\\\\.\\pipe\\Rovewire.Data.' + binding.endpoint + '.' + index;
    const socket = connect(path);
    sockets.add(socket);
    let used = false;
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      ready.delete(socket);
      // Successful requests are replenished immediately. Back off only
      // while the window is starting or being recovered by the launcher.
      lane(index, used ? 0 : Math.min(1000, delay ? delay * 2 : 20));
    });
    const buffer = Buffer.alloc(proof.length);
    let offset = 0;
    function authenticate(chunk) {
      const suffix = chunk.length - (proof.length - offset);
      offset += chunk.copy(buffer, offset, 0, Math.min(chunk.length, proof.length - offset));
      if (offset !== proof.length) return;
      socket.pause();
      socket.off('data', authenticate);
      if (closed || !timingSafeEqual(proof, buffer)) return socket.destroy();
      buffer.fill(0);
      used = true;
      ready.set(socket,index);
      if (suffix > 0) socket.unshift(chunk.subarray(chunk.length - suffix));
      server.emit('connection',socket);
      socket.resume();
    }
    socket.on('data', authenticate);
  }

  for (let index = 0; index < dataLanes; index++) lane(index);
  return {
    accept(req, clients) {
      const lane = ready.get(req.socket);
      ready.delete(req.socket);
      if (closed || lane === undefined || req.httpVersion !== '1.0' ||
          req.headers.host !== privateOrigin.host ||
          req.headers.origin !== undefined || req.headers.referer !== undefined ||
          req.headers.connection !== 'close' ||
          !/^\/(?!\/)/.test(req.url) || /[\\#\r\n]/.test(req.url) ||
          !['GET','POST'].includes(req.method)) return false;
      const fields = Object.keys(req.headersDistinct);
      if (fields.some(key => !['host','connection','content-length','content-type','x-rovewire-client'].includes(key)
          || req.headersDistinct[key].length !== 1)) return false;
      if (req.method === 'GET' && Number(req.headers['content-length'] ?? '0') !== 0) return false;
      if (req.method === 'POST' && (req.headers['content-type'] !== 'application/json' ||
          !req.headers['content-length'] || Number(req.headers['content-length']) > 12 * 1024 * 1024)) return false;
      if (lane === 0) return req.method === 'GET' && req.url === '/api/events' && !req.headers['x-rovewire-client'];
      if (!clients.get(req.headers['x-rovewire-client'])?.res) return false;
      let url;
      try {
        url = new URL(req.url,privateOrigin);
        if (/%2f|%5c/i.test(url.pathname) || /[\x00-\x1f]/.test(decodeURIComponent(url.pathname))) return false;
      } catch { return false; }
      if (url.pathname !== req.url.split('?')[0]) return false;
      if (new Set(url.searchParams.keys()).size !== url.searchParams.size) return false;
      const path = url.pathname;
      if (req.method === 'GET') {
        if (path === '/status') return !url.search;
        const action = /^\/api\/sessions\/[^/]+\/(snapshot|history|candidates)$/.exec(path)?.[1];
        const fields = path === '/api/catalog' ? ['q','page','host','workspace','limit','device'] :
          path === '/api/usage' ? ['start','end','cursor'] :
          action === 'snapshot' ? ['rowsTag'] : action === 'history' ? ['before','through'] :
          action === 'candidates' ? ['kind','query','page'] : null;
        return fields !== null && [...url.searchParams.keys()].every(key => fields.includes(key));
      }
      return !url.search && (/^\/api\/(subscriptions|pairing|connections|workspaces|files|save|exchange)$/.test(path) ||
        /^\/api\/agents\/[a-z-]+\/pick-workspace$/.test(path) ||
        /^\/api\/sessions\/(create|bind)$/.test(path) ||
        /^\/api\/sessions\/[^/]+\/(submit|lookup|cancel|queue|respond|command|fork|models|permissions|modes|changes|pending|release|resume|reasoning|rename|archive|compact|workspace)$/.test(path));
    },
    close() {
      closed = true;
      proof.fill(0);
      for (const timer of retries) clearTimeout(timer);
      retries.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  };
}
