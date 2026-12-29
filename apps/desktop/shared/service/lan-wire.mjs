import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isId, isPort, lanError } from './lan-trust.mjs';

// Private desktop-service pipe. No local web request or adapter protocol is
// forwarded as a byte stream, including to an authenticated remote endpoint.
export async function openLanWire({gateway, root, profile, host, port, opened, message, closed, lost, track}) {
  const child = spawn(gateway, ['lan'], {cwd:root, stdio:['pipe','pipe','ignore'], windowsHide:true});
  const startup = Promise.withResolvers(), pending = new Map(), links = new Set();
  let tag = 0, ready = false, ended = false;
  const timeout = setTimeout(shutdown, 15_000).unref();
  function shutdown() {
    if (ended) return;
    ended = true;
    clearTimeout(timeout);
    const error = lanError('peer_unavailable');
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    child.stdin.destroy();
    const kill = setTimeout(() => child.kill(), 3500).unref();
    child.once('close', () => clearTimeout(kill));
    if (ready) lost(); else startup.reject(error);
  }
  // The Windows process retains its working directory until it actually
  // closes, including after a failed handshake or a retired connection.
  track?.(shutdown, new Promise(resolve => child.once('close', resolve)));
  for (const stream of [child, child.stdin, child.stdout]) stream.on('error', shutdown);
  child.once('exit', shutdown);
  function write(input) {
    if (ended || child.stdin.destroyed) throw lanError('peer_unavailable');
    if (child.stdin.writableLength > 32 * 1024 * 1024) throw lanError('backpressure');
    child.stdin.write(JSON.stringify(input) + '\n');
  }
  function close(link) {
    if (!links.delete(link) || ended) return;
    try { write({op:'close',link}); } catch { shutdown(); }
    closed(link);
  }
  function ask(command) {
    const id = ++tag;
    const waiter = Promise.withResolvers();
    const timer = setTimeout(() => waiter.reject(lanError('peer_unavailable')), 9_000).unref();
    pending.set(id,waiter);
    try { write({...command, tag:id}); } catch (error) { waiter.reject(error); }
    return waiter.promise.finally(() => { clearTimeout(timer); pending.delete(id); });
  }
  function read(line) {
    const obj = JSON.parse(line);
    if (!ready) {
      if (obj.event !== 'ready' || obj.id !== profile.local.id || !isPort(obj.port)) return shutdown();
      ready = true;
      clearTimeout(timeout);
      startup.resolve(obj.port);
      return;
    }
    const {link, event, tag:id} = obj;
    const waiter = pending.get(id);
    if (event === 'failed') return waiter?.reject(lanError('peer_unavailable'));
    if (event === 'qr') return waiter?.resolve(obj.rows);
    if (!Number.isSafeInteger(link)) return shutdown();
    if (event === 'open') {
      links.add(link);
      if (!isId(obj.id)) return close(link);
      if (id != null) return waiter ? waiter.resolve(obj) : close(link);
      return opened(obj);
    }
    if (!links.has(link)) return;
    if (event === 'closed') {
      links.delete(link);
      closed(link);
    } else if (event === 'message') {
      try { message(link,JSON.parse(obj.data)); } catch { close(link); }
    }
  }
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  lines.on('line', line => {
    if (!ended) try { read(line); } catch { shutdown(); }
  });
  lines.on('error', shutdown);
  try {
    write({op:'init', host, port, secret:profile.init()});
  } catch { shutdown(); }
  const listening = await startup.promise;
  return {
    port:listening,
    dial:({id,ip,port}) => ask({op:'dial', id, ip, port}),
    qr:text => ask({op:'qr', text}),
    allow:link => write({op:'allow', link}),
    send(link, payload) {
      if (!links.has(link)) throw lanError('disconnected');
      const data = JSON.stringify(payload);
      if (Buffer.byteLength(data) > 24 * 1024 * 1024) throw lanError('payload_too_large');
      write({op:'send',link,data});
    },
    close, shutdown,
  };
}
