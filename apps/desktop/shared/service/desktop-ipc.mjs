import { spawn } from 'node:child_process';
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
  let serial = 0, capabilities;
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
        if (!hello && msg.type === 'progress') { waiter.progress?.(msg.progress); continue; }
        if (!hello && !['result','error'].includes(msg.type)) throw Error();
        pending.delete(id);
        waiter.resolve(msg);
      }
    } catch { socket.destroy(); }
  });

  function send(frame, progress) {
    if (socket.destroyed) throw Error('Launcher disconnected');
    const raw = Buffer.from(JSON.stringify(frame));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(raw.length);
    const reply = Promise.withResolvers();
    pending.set(frame.id ?? '', {...reply,progress});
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
    capabilities = ack.capabilities;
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
  async function invoke(method, params = {}, {signal, progress} = {}) {
    if (signal?.aborted) throw failure('cancelled');
    const id = String(++serial);
    let cancelled=false;
    const cancel = () => {
      if (cancelled) return;
      cancelled=true;
      const bytes = Buffer.from(JSON.stringify({type:'cancel',id}));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      if (!socket.destroyed) socket.write(Buffer.concat([size,bytes]));
    };
    // Keep the decoder slot for a late result but release this transaction.
    const timer=method.startsWith('picker.') ? undefined : setTimeout(()=>{
      cancel();
      const waiter=pending.get(id);
      if(waiter)waiter.progress=undefined;
      waiter?.reject(failure(signal?.aborted?'cancelled':'timeout'));
    }, method==='adapter.install'?120000:30000);
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      const msg = await send({type:'request',id,method,params},progress);
      if (signal?.aborted) throw failure('cancelled');
      if (msg.type === 'error') throw failure(msg.code);
      return msg.result;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort',cancel); }
  }
  return {
    socket, invoke: capabilities.includes('discovery.scan') ? invoke : undefined,
    supports:method=>capabilities.includes(method),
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

const failure = code => Object.assign(Error(code),{code});

// The bridge handles public exchanges. Only this private pair of pipes can
// mutate managed hosts. A lost frame invalidates the entire owner connection.
export async function openOwner(gateway, config, cwd, env, lost) {
  const child = spawn(gateway,[config,'--owned'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  let buffer = Buffer.alloc(0), serial = 0, closed = false;
  const pending = new Map();
  function disconnected() {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) waiter.reject(failure('gateway_unavailable'));
    pending.clear();
    child.stdin.destroy();
    lost();
  }
  child.on('error',disconnected);
  child.stdin.on('error',disconnected);
  child.stdout.on('error',disconnected);
  child.on('close',disconnected);
  child.stdout.on('data', chunk => {
    try {
      buffer = Buffer.concat([buffer,chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE();
        if (!length || length > limit) return disconnected();
        if (buffer.length < length+4) return;
        const value = JSON.parse(buffer.subarray(4, length+4));
        buffer = buffer.subarray(length+4);
        const id = value.control_id ?? 0;
        delete value.control_id;
        const waiter = pending.get(id);
        if (!waiter) {
          // An expired command may complete after its caller started rollback.
          if (Number.isSafeInteger(id) && id > 0 && id <= serial) continue;
          return disconnected();
        }
        pending.delete(id);
        if (value.error) waiter.reject(failure(value.error));
        else waiter.resolve(value);
      }
    } catch { disconnected(); }
  });
  async function exchange(command) {
    if (closed) throw failure('gateway_unavailable');
    const id = command ? ++serial : 0;
    const waiter = Promise.withResolvers();
    pending.set(id, waiter);
    // The owner's own startup timeout expires first, leaving this pipe usable
    // for status and rollback. Never tear down other agents on a slow request.
    const deadline = setTimeout(() => {
      if (!command) return disconnected();
      pending.delete(id);
      waiter.reject(failure('timeout'));
    }, command?.op === 'host.register' ? 155000 : 90000);
    try {
      if (command) {
        const bytes = Buffer.from(JSON.stringify({...command,control_id:id}));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(bytes.length);
        child.stdin.write(Buffer.concat([size,bytes]));
      }
      return await waiter.promise;
    } finally { clearTimeout(deadline); }
  }
  await exchange();
  return {
    command: exchange,
    async close() {
      if (closed) return;
      closed = true;
      for (const waiter of pending.values()) waiter.reject(failure('gateway_unavailable'));
      pending.clear();
      const exit = once(child,'close');
      child.stdin.end();
      const deadline = setTimeout(()=>child.kill(),15000);
      try { await exit; } finally { clearTimeout(deadline); }
    },
  };
}
