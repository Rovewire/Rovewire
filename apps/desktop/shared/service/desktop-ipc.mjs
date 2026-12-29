import { spawn } from 'node:child_process';
import net from 'node:net';
import { once } from 'node:events';
import { windowBinding } from './window-data.mjs';

const protocol = 'desktop_ipc_v2';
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
  let serial = 0, capabilities, stopId, onStop;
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
        if (msg.type === 'stop') {
          if (!onStop || stopId || typeof msg.id !== 'string' || !/^[0-9a-f]{64}$/.test(msg.id) ||
              Object.keys(msg).length !== 2) throw Error();
          stopId = msg.id;
          void onStop();
          continue;
        }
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
    async ready(instance, shutdown) {
      if (onStop || typeof shutdown !== 'function') throw Error('Invalid startup');
      onStop = shutdown;
      const reply = await request('service.ready', {instance,revision:3});
      if (reply.type !== 'result') throw Error('Launcher rejected readiness');
      return windowBinding(reply.result, instance);
    },
    async shutdown() {
      try {
        const response = await request('service.shutdown', stopId ? {id:stopId} : {});
        if (response.type !== 'result') throw Error('Launcher rejected shutdown');
      } finally { socket.destroy(); }
    },
  };
}

const failure = code => Object.assign(Error(code),{code});

// The bridge handles public exchanges. Only this private pair of pipes can
// mutate managed hosts. A lost frame invalidates the entire owner connection.
export async function openOwner(gateway, config, cwd, env, lost, {spawnChild = spawn, startupSignal, attach} = {}) {
  if (startupSignal?.aborted) throw failure('cancelled');
  const child = spawnChild(gateway,[config,'--owned'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  let buffer = Buffer.alloc(0), serial = 0, ready = false, closed = false;
  const pending = new Map();
  const stopped = Promise.withResolvers();
  let reapTimer, released = false;

  // On Windows a pipe can outlive the process. Exit alone ends ownership.
  function release() {
    if (released) return;
    released = true;
    clearTimeout(reapTimer);
    child.stdin?.destroy();
    child.stdout?.destroy();
    stopped.resolve();
  }
  function signal(name, next) {
    // Arm the deadline first so even a synchronous exit can cancel it.
    reapTimer = setTimeout(next, 2000);
    try { child.kill(name); } catch { /* A failed signal is not proof of exit. */ }
  }
  function terminate() {
    signal('SIGTERM', () => {
      signal('SIGKILL', () => {
        child.unref();
        release();
      });
    });
  }
  function stop(unexpected) {
    if (closed) return stopped.promise;
    closed = true;
    for (const waiter of pending.values()) waiter.reject(failure('gateway_unavailable'));
    pending.clear();
    buffer = Buffer.alloc(0);
    if (child.pid == null) release(); // Spawn failed before creating a process.
    if (!released) {
      // EOF lets a running gateway drain its managed hosts. Before readiness
      // there is no control loop to consume EOF and no caller to close us.
      if (ready) reapTimer = setTimeout(terminate, 15000);
      else terminate();
      if (unexpected || !ready) child.stdin?.destroy();
      else {
        try { child.stdin.end(); } catch { child.stdin.destroy(); }
      }
    }
    if (unexpected) lost();
    return stopped.promise;
  }
  function disconnected() { stop(true); }
  function exited() { release(); disconnected(); }
  child.on('error',disconnected);
  child.once('exit',exited);
  child.once('close',exited);
  child.stdin?.on('error',disconnected);
  child.stdin?.once('close',disconnected);
  child.stdout?.on('error',disconnected);
  child.stdout?.once('end',disconnected);
  child.stdout?.once('close',disconnected);
  child.stdout?.on('data', chunk => {
    if (closed) return;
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
  async function exchange(command, signal) {
    if (closed) throw failure('gateway_unavailable');
    if (signal?.aborted) throw failure('cancelled');
    const id = command ? ++serial : 0;
    const waiter = Promise.withResolvers();
    pending.set(id, waiter);
    const abortStart = command?.op === 'host.register' && signal ? () => {
      // Wait for the original reply. A concurrent ready must return its
      // generation so the manager can release exactly that installation.
      if (pending.has(id) && !closed) {
        void exchange({op:'host.cancel_start', agent_id:command.agent_id,
          registration_id:id}).catch(()=>{});
      }
    } : null;
    if (abortStart) signal.addEventListener('abort',abortStart,{once:true});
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
        const frame = Buffer.concat([size,bytes]);
        try {
          child.stdin.write(frame, error => { if (error) disconnected(); });
        } catch { disconnected(); }
      }
      return await waiter.promise;
    } finally {
      if (abortStart) signal.removeEventListener('abort',abortStart);
      pending.delete(id);
      clearTimeout(deadline);
    }
  }
  if (!child.stdin || !child.stdout) disconnected();
  const cancelStartup = () => stop(false);
  startupSignal?.addEventListener('abort',cancelStartup,{once:true});
  try {
    if (startupSignal?.aborted) throw failure('cancelled');
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0) throw failure('gateway_unavailable');
    // Node keeps the authenticated control pipe. The data bridge may bind
    // concurrently but must attach to this child, never an existing owner.
    const handshake = exchange().then(() => {
      if (closed) throw failure('gateway_unavailable');
      ready = true;
    });
    // Normalize synchronous attachment failures before either task can reject.
    const connect = async () => attach?.(child.pid);
    await Promise.all([handshake, connect()]);
    if (closed) throw failure('gateway_unavailable');
  } catch (error) {
    const released = stop(false);
    if (startupSignal?.aborted || attach) await released;
    throw error;
  } finally {
    startupSignal?.removeEventListener('abort',cancelStartup);
  }
  return {command:exchange, close:() => stop(false)};
}
