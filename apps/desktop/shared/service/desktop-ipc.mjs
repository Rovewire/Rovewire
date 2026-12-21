import net from 'node:net';
import { once } from 'node:events';

const protocol = 'desktop_ipc_v1';
const limit = 1048576;

async function credential() {
  let bytes = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    if (bytes.length + chunk.length > 64) throw Error('Invalid credential');
    bytes = Buffer.concat([bytes, chunk]);
  }
  const token = bytes.toString('latin1');
  bytes.fill(0);
  if (!/^[0-9a-f]{64}$/.test(token)) throw Error('Invalid credential');
  return token;
}

export async function connectDesktop(path) {
  let token = await credential();
  const socket = net.connect(path);
  await once(socket, 'connect');
  const pending = new Map();
  let serial = 0;
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let buffer = Buffer.alloc(0);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    for (const {reject} of pending.values()) reject(Error('Launcher disconnected'));
    pending.clear();
  });
  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      while (buffer.length >= 4) {
        const n = buffer.readUInt32BE();
        if (!n || n > limit) throw Error();
        if (buffer.length < n + 4) return;
        const msg = JSON.parse(decoder.decode(buffer.subarray(4, n + 4)));
        buffer = buffer.subarray(n + 4);
        const hello = msg.type === 'hello_ack';
        const id = hello ? '' : msg.id;
        const waiter = pending.get(id);
        if (!waiter || (!hello && !id)) throw Error();
        if (!hello && msg.type === 'progress') continue;
        if (!hello && !['result','error'].includes(msg.type)) throw Error();
        pending.delete(id);
        waiter.resolve(msg);
      }
    } catch { socket.destroy(); }
  });

  function send(frame) {
    if (socket.destroyed) throw Error('Launcher disconnected');
    const raw = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(raw.length);
    const reply = Promise.withResolvers();
    pending.set(frame.id ?? '', reply);
    socket.write(Buffer.concat([header, raw]));
    return reply.promise;
  }

  try {
    socket.on('timeout', () => socket.destroy());
    socket.setTimeout(25000);
    const hello = send({type:'hello',protocol,token});
    token = undefined;
    const ack = await hello;
    if (ack.protocol !== protocol || !Array.isArray(ack.capabilities) ||
        !['service.ready','service.shutdown'].every(name => ack.capabilities.includes(name)))
      throw Error('Invalid Launcher capabilities');
    socket.setTimeout(0);
  } catch (error) {
    socket.destroy();
    throw error;
  }

  async function request(method, params) {
    socket.setTimeout(25000);
    const reply = await send({type:'request',id:String(++serial),method,params});
    if (!pending.size) socket.setTimeout(0);
    return reply;
  }
  return {
    socket,
    async ready(url) {
      let response = await request('service.ready', {url});
      if (response.type === 'error' && response.code === 'browser_open_failed')
        response = await request('browser.open');
      if (response.type !== 'result') throw Error('Launcher rejected readiness');
    },
    async shutdown() {
      try {
        const response = await request('service.shutdown');
        if (response.type !== 'result') throw Error('Launcher rejected shutdown');
      } finally { socket.destroy(); }
    },
  };
}
